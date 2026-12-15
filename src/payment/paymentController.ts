import { Request, Response } from "express"
import mongoose from "mongoose"
import createHttpError from "http-errors"
import { PaymentGW } from "./paymentTypes.js"
import orderModel from "../order/orderModel.js";
import { OrderEvents, PaymentMode, PaymentStatus } from "../order/orderTypes.js";
import { MessageBroker } from "../types/broker.js";
import customerModel from "../customer/customerModel.js";
import logger from "../config/logger.js";

export class PaymentController {

    constructor(private paymentGw: PaymentGW, private broker: MessageBroker){}

     handleWebhook = async(req: Request, res: Response) => {
        const signatureHeader = req.headers["stripe-signature"]
        const signature = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader
        const rawBody = (req as Request & { rawBody?: Buffer }).rawBody

        if (!signature || !rawBody) {
            throw createHttpError(400, "Invalid webhook request")
        }

        let event
        try {
            event = this.paymentGw.verifyWebhook(rawBody, signature)
        } catch {
            throw createHttpError(400, "Invalid webhook signature")
        }

        if (
            event.type === "checkout.session.completed" ||
            event.type === "checkout.session.async_payment_succeeded" ||
            event.type === "checkout.session.async_payment_failed"
        ) {
            const sessionId = event.data?.object?.id
            if (typeof sessionId !== "string" || !sessionId) {
                throw createHttpError(400, "Invalid webhook payload")
            }

            const verifiedSession = await this.paymentGw.getSession(sessionId)
            const orderId = verifiedSession.metadata?.orderId
            if (typeof orderId !== "string" || !mongoose.Types.ObjectId.isValid(orderId)) {
                throw createHttpError(400, "Invalid payment session metadata")
            }

            const isPaymentSuccess = verifiedSession.paymentStatus === "paid"
            const targetPaymentStatus = isPaymentSuccess
                ? PaymentStatus.PAID
                : PaymentStatus.FAILED

            // Only update card orders that have not already been marked paid.
            const updatedOrder = await orderModel.findOneAndUpdate(
                {
                    _id: new mongoose.Types.ObjectId(orderId),
                    paymentMode: PaymentMode.CARD,
                    ...(isPaymentSuccess ? {} : { paymentStatus: { $ne: PaymentStatus.PAID } }),
                },
                {
                    paymentStatus: targetPaymentStatus,
                },
                {
                    new: true,
                },
            )

            if (!updatedOrder) {
                return res.json({ success: true })
            }

            const customer = await customerModel.findOne({
                _id: updatedOrder.customerId,
            });

            const brokerMessage = {
                event_type: OrderEvents.PAYMENT_STATUS_UPDATE,
                data: {
                    ...updatedOrder.toObject(),
                    customerId: customer
                        ? {
                            _id: customer._id,
                            firstName: customer.firstName,
                            lastName: customer.lastName,
                            email: customer.email,
                        }
                        : null,
                },
            };

            try {
                await this.broker.sendMessage(
                    "order",
                    JSON.stringify(brokerMessage),
                    updatedOrder._id.toString(),
                );
            } catch (err) {
                logger.error("Failed to publish payment status event", {
                    orderId: updatedOrder._id.toString(),
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        }

        return res.json({
            success: true
        })
    }
}
