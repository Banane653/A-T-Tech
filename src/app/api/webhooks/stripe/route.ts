import { NextResponse } from 'next/server';
import { headers } from 'next/headers';
import Stripe from 'stripe';
import { prisma } from '@/lib/prisma';
import { createOdooInvoice } from '@/services/odoo.service';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY as string, {
    apiVersion: '2026-10-28.endive',
});

const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET!;

export async function POST(request: Request) {
    try {
        const body = await request.text();
        const headersList = await headers();
        const signature = headersList.get('stripe-signature');

        if (!signature) {
            return NextResponse.json({ error: 'Signature manquante' }, { status: 400 });
        }

        let event: Stripe.Event;

        try {
            event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : 'Erreur inconnue';
            console.error('❌ Erreur de signature Webhook:', message);
            return NextResponse.json({ error: `Webhook Error: ${message}` }, { status: 400 });
        }

        // 1. Premier paiement : activation de l'abonnement + 1re facture Odoo
        if (event.type === 'checkout.session.completed') {
            const session = event.data.object as Stripe.Checkout.Session;
            const companyId = session.metadata?.companyId;

            if (companyId) {
                const updatedCompany = await prisma.company.update({
                    where: { id: companyId },
                    data: {
                        subscriptionStatus: 'active',
                        stripeCustomerId: session.customer as string,
                        stripeSubscriptionId: session.subscription as string,
                    },
                    include: {
                        users: {
                            where: { role: 'ADMIN' },
                            take: 1,
                        },
                    },
                });
                console.log(`✅ Abonnement activé pour l'entreprise ${companyId}`);

                const adminUser = updatedCompany.users[0];
                if (adminUser) {
                    try {
                        await createOdooInvoice(
                            updatedCompany.name,
                            adminUser.email,
                            updatedCompany.vatNumber,
                            session.amount_total || 0
                        );
                        console.log(`🧾 1re facture Odoo créée pour ${updatedCompany.name}`);
                    } catch (err) {
                        console.error('❌ Échec création facture Odoo (1er mois):', err);
                    }
                } else {
                    console.warn(`⚠️ Aucun utilisateur ADMIN trouvé pour l'entreprise ${companyId}`);
                }
            }
        }

        // 2. Renouvellements automatiques (mois 2, 3, ...) : facture Odoo
        if (event.type === 'invoice.paid') {
            const invoice = event.data.object as Stripe.Invoice;

            // Ignore le 1er mois (subscription_create), déjà géré par checkout.session.completed
            if (invoice.billing_reason !== 'subscription_cycle') {
                return NextResponse.json({ received: true });
            }

            // Ignore les factures à 0 € (ex. code promo 100 %)
            if ((invoice.amount_paid ?? 0) <= 0) {
                console.log(`ℹ️ Facture ${invoice.id} ignorée (montant payé = 0)`);
                return NextResponse.json({ received: true });
            }

            const stripeCustomerId =
                typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;

            const subscriptionObj =
                invoice.parent?.type === 'subscription_details'
                    ? invoice.parent.subscription_details?.subscription
                    : null;
            const stripeSubscriptionId =
                typeof subscriptionObj === 'string' ? subscriptionObj : subscriptionObj?.id;

            if (!stripeSubscriptionId && !stripeCustomerId) {
                console.warn(`⚠️ Facture ${invoice.id} sans subscriptionId ni customerId`);
                return NextResponse.json({ received: true });
            }

            const company =
                (stripeSubscriptionId
                    ? await prisma.company.findFirst({
                          where: { stripeSubscriptionId },
                          include: { users: { where: { role: 'ADMIN' }, take: 1 } },
                      })
                    : null) ??
                (stripeCustomerId
                    ? await prisma.company.findFirst({
                          where: { stripeCustomerId },
                          include: { users: { where: { role: 'ADMIN' }, take: 1 } },
                      })
                    : null);

            if (!company) {
                console.error(
                    `❌ Entreprise introuvable pour la facture ${invoice.id} (sub: ${stripeSubscriptionId}, customer: ${stripeCustomerId})`
                );
                return NextResponse.json({ received: true });
            }

            const adminUser = company.users[0];
            if (!adminUser) {
                console.warn(`⚠️ Aucun utilisateur ADMIN trouvé pour l'entreprise ${company.id}`);
                return NextResponse.json({ received: true });
            }

            try {
                await createOdooInvoice(
                    company.name,
                    adminUser.email,
                    company.vatNumber,
                    invoice.amount_paid
                );
                console.log(`🧾 Facture Odoo de renouvellement créée pour ${company.name} (${invoice.id})`);
            } catch (err) {
                console.error(`❌ Échec création facture Odoo (${invoice.id}):`, err);
            }
        }

        // 3. Annulation de l'abonnement
        if (event.type === 'customer.subscription.deleted') {
            const subscription = event.data.object as Stripe.Subscription;

            await prisma.company.updateMany({
                where: { stripeSubscriptionId: subscription.id },
                data: { subscriptionStatus: 'canceled' },
            });
            console.log(`❌ Abonnement annulé (Sub ID: ${subscription.id})`);
        }

        return NextResponse.json({ received: true });
    } catch (error) {
        console.error('❌ Erreur critique Webhook:', error);
        return NextResponse.json({ error: 'Erreur serveur interne' }, { status: 500 });
    }
}