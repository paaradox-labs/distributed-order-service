import Stripe from "stripe";
import { CustomMetaData, PaymentGW, PaymentOptions, VerifiedSession, VerifiedWebhookEvent } from "./paymentTypes.js";
import config from "config"

export class StripeGateway implements PaymentGW {
    private stripe: Stripe
    private webhookSecret: string | undefined

    constructor() {
        this.stripe = new Stripe(config.get("stripe.secretKey"))
        this.webhookSecret = config.has("stripe.webhookSecret")
            ? config.get<string>("stripe.webhookSecret")
            : undefined
    }

    verifyWebhook(payload: Buffer | string, signature: string): VerifiedWebhookEvent {
        if (!this.webhookSecret) {
            throw new Error("Stripe webhook secret is not configured")
        }
        if (!signature) {
            throw new Error("Missing Stripe signature")
        }
        return this.stripe.webhooks.constructEvent(
            payload,
            signature,
            this.webhookSecret,
        ) as unknown as VerifiedWebhookEvent
    }

    async createSession(options: PaymentOptions) {
        const session = await this.stripe.checkout.sessions.create({
            // todo: get customer email from the db
            // customer_email: options.email ,
            metadata:{
                orderId: options.orderId,
                restaurantId: options.tenantId
            },
            billing_address_collection: "required",
            // todo: In Future, Capture structure address from the customer
            // payment_intent_data:{
            //     shipping:{
            //         name: "Aditya V",
            //         address: {
            //             line1: "Some Place",
            //             city: "Mumbai",
            //             country: "India",
            //             postal_code: "400067"
            //         }
            //     }
            // },
            line_items:[
                {
                    price_data: {
                        unit_amount: options.amount * 100,
                        product_data:{
                            name: "Online Pizza Order",
                            description: "Total Amount to be paid",
                            images: [
                                "https://dynamic-media-cdn.tripadvisor.com/media/photo-o/1b/06/1c/2f/we-have-many-different.jpg?w=1400&h=800&s=1"
                            ]
                        },
                        currency: options.currency || "inr",
                    },
                    quantity: 1
                }
            ],
            mode: "payment", 
            success_url: `${config.get("frontend.clientUI")}/payment?success=true&orderId=${options.orderId}&restaurantId=${options.tenantId}`,
            cancel_url: `${config.get("frontend.clientUI")}/payment?success=false&orderId=${options.orderId}&restaurantId=${options.tenantId}`  
        },
    {
        idempotencyKey: options.idempotencyKey
    }
    )
    return{
        id: session.id,
        paymentUrl: session.url,
        paymentStatus: session.payment_status,
    };
    }

    async getSession(id: string) {
        const session = await this.stripe.checkout.sessions.retrieve(id)
        const verifiedSession: VerifiedSession = {
            id: session.id,
            paymentStatus: session.payment_status,
            metadata: session.metadata as unknown as CustomMetaData
        }
        
        return verifiedSession
    }
}