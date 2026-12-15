
export interface PaymentOptions {
    currency: "inr",
    amount: number;
    orderId: string
    tenantId: string
    idempotencyKey?: string 
}

type GatewayPaymentStatus = "no_payment_required" | "paid" | "unpaid"

interface PaymentSession {
    id: string
    paymentUrl: string
    paymentStatus: GatewayPaymentStatus
}

export interface CustomMetaData {
    orderId: string
}

export interface VerifiedSession {
    id: string
    metadata: CustomMetaData;
    paymentStatus: GatewayPaymentStatus
}

export interface VerifiedWebhookEvent {
    id: string;
    type: string;
    data: {
        object: {
            id?: string;
            payment_status?: string;
            metadata?: Record<string, string>;
        };
    };
}

export interface PaymentGW {
    createSession: (options: PaymentOptions) => Promise<PaymentSession>;
    getSession: (id: string) => Promise<VerifiedSession>;
    verifyWebhook: (payload: Buffer | string, signature: string) => VerifiedWebhookEvent;
}
