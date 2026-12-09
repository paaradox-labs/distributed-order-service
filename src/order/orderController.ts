
import { NextFunction, Request, Response } from "express"
import { Request as AuthRequest } from "express-jwt"
import { ProductPricingCache, ROLES, ToppingPriceCache } from "../types/index.js"
import productCacheModel from "../productCache/productCacheModel.js"
import toppingCacheModel from "../toppingCache/toppingCacheModel.js"
import couponModel from "../coupon/couponModel.js"
import orderModel from "./orderModel.js"
import { OrderEvents, OrderStatus, PaymentMode, PaymentStatus } from "./orderTypes.js"
import idempotencyModel from "../idempotency/idempotencyModel.js"
import createHttpError from "http-errors"
import mongoose from "mongoose"
import { PaymentGW } from "../payment/paymentTypes.js"
import { MessageBroker } from "../types/broker.js"
import customerModel from "../customer/customerModel.js"
import logger from "../config/logger.js"

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"])
const MAX_CART_ITEMS = 100
const MAX_ITEM_QTY = 100
const MAX_TOPPINGS_PER_ITEM = 50
const MAX_PAGE_SIZE = 100
const ALLOWED_ORDER_FIELDS = new Set([
    "_id",
    "cart",
    "address",
    "comment",
    "customerId",
    "deliveryCharges",
    "discount",
    "taxes",
    "total",
    "orderStatus",
    "paymentMode",
    "paymentStatus",
    "paymentId",
    "tenantId",
    "createdAt",
    "updatedAt",
])

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof mongoose.Types.ObjectId)

const isSafeKey = (key: string) => !FORBIDDEN_KEYS.has(key)

const safeString = (value: unknown, field: string, maxLength: number): string => {
    if (typeof value !== "string") {
        throw createHttpError(400, `${field} must be a string`)
    }
    const trimmed = value.trim()
    if (!trimmed || trimmed.length > maxLength) {
        throw createHttpError(400, `Invalid ${field}`)
    }
    return trimmed
}

const parsePositiveInt = (
    value: unknown,
    field: string,
    fallback: number,
    max: number,
): number => {
    if (value === undefined || value === "") return fallback
    if (typeof value !== "string" || !/^\d+$/.test(value)) {
        throw createHttpError(400, `Invalid ${field}`)
    }
    const parsed = Number(value)
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw createHttpError(400, `Invalid ${field}`)
    }
    return Math.min(parsed, max)
}

const parseTenantId = (value: unknown): string => {
    if (typeof value !== "string" || !/^\d{1,15}$/.test(value)) {
        throw createHttpError(400, "Invalid tenantId")
    }
    const parsed = Number(value)
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw createHttpError(400, "Invalid tenantId")
    }
    return String(parsed)
}

export class OrderController {
    constructor(private paymentGw: PaymentGW, private broker: MessageBroker) {}

    private getCustomerSummary(customer) {
        if (!customer) return null
        return {
            _id: customer._id,
            firstName: customer.firstName,
            lastName: customer.lastName,
            email: customer.email,
        }
    }

    private async getOrCreateCustomer(auth) {
        if (!auth?.sub) {
            throw createHttpError(401, "Authentication required")
        }
        let customer = await customerModel.findOne({ userId: auth.sub })
        if (!customer) {
            try {
                customer = await customerModel.create({
                    userId: auth.sub,
                    firstName: auth.firstName || "Customer",
                    lastName: auth.lastName || "",
                    email: auth.email || "",
                    addresses: [],
                })
            } catch (err) {
                // Handle a concurrent first-request creation.
                customer = await customerModel.findOne({ userId: auth.sub })
                if (!customer) throw err
            }
        }
        return customer
    }

    private validateAndNormalizeCartInput(cart: unknown) {
        if (!Array.isArray(cart) || cart.length === 0 || cart.length > MAX_CART_ITEMS) {
            throw createHttpError(400, "Cart must be a non-empty array")
        }

        return cart.map((rawItem, index) => {
            if (!isPlainObject(rawItem)) {
                throw createHttpError(400, `Invalid cart item at index ${index}`)
            }
            const raw = rawItem as Record<string, unknown>
            const productId = raw._id
            if (
                typeof productId !== "string" ||
                !mongoose.Types.ObjectId.isValid(productId)
            ) {
                throw createHttpError(400, `Invalid product id at index ${index}`)
            }

            const qty = raw.qty
            if (
                typeof qty !== "number" ||
                !Number.isInteger(qty) ||
                qty < 1 ||
                qty > MAX_ITEM_QTY
            ) {
                throw createHttpError(400, `Invalid quantity at index ${index}`)
            }

            const chosen = raw.chosenConfiguration
            if (!isPlainObject(chosen)) {
                throw createHttpError(400, `Invalid chosen configuration at index ${index}`)
            }
            const rawPriceConfig = chosen.priceConfiguration
            if (!isPlainObject(rawPriceConfig) || Object.keys(rawPriceConfig).length === 0) {
                throw createHttpError(400, `Invalid price configuration at index ${index}`)
            }
            const priceConfiguration: Record<string, string> = {}
            for (const [key, value] of Object.entries(rawPriceConfig)) {
                if (!isSafeKey(key) || typeof value !== "string" || !value.trim()) {
                    throw createHttpError(400, `Invalid price configuration at index ${index}`)
                }
                priceConfiguration[key] = value
            }

            const rawToppings = chosen.selectedToppings
            if (
                rawToppings !== undefined &&
                (!Array.isArray(rawToppings) || rawToppings.length > MAX_TOPPINGS_PER_ITEM)
            ) {
                throw createHttpError(400, `Invalid toppings at index ${index}`)
            }
            const rawToppingsArray: unknown[] = Array.isArray(rawToppings)
                ? rawToppings
                : []
            const selectedToppings = rawToppingsArray.map((rawTopping) => {
                if (!isPlainObject(rawTopping)) {
                    throw createHttpError(400, `Invalid topping at index ${index}`)
                }
                const toppingId = rawTopping.id
                if (
                    typeof toppingId !== "string" ||
                    !mongoose.Types.ObjectId.isValid(toppingId)
                ) {
                    throw createHttpError(400, `Invalid topping id at index ${index}`)
                }
                return {
                    id: toppingId,
                    name: typeof rawTopping.name === "string" ? rawTopping.name.slice(0, 120) : "",
                    image: typeof rawTopping.image === "string" ? rawTopping.image.slice(0, 500) : "",
                }
            })

            return {
                _id: productId,
                name: typeof raw.name === "string" ? raw.name.slice(0, 200) : "",
                image: typeof raw.image === "string" ? raw.image.slice(0, 500) : "",
                qty,
                chosenConfiguration: {
                    priceConfiguration,
                    selectedToppings,
                },
            }
        })
    }

    private normalizeCachedPriceConfiguration(value: unknown) {
        let config = value
        if (config instanceof Map) {
            config = Object.fromEntries(config)
            // Nested availableOptions can be a Map when Mongoose returns a document.
            const normalized: Record<string, unknown> = {}
            for (const [key, entry] of Object.entries(config as Record<string, unknown>)) {
                if (!isSafeKey(key)) continue
                if (entry instanceof Map) {
                    normalized[key] = Object.fromEntries(entry)
                } else if (isPlainObject(entry) && entry.availableOptions instanceof Map) {
                    normalized[key] = {
                        ...entry,
                        availableOptions: Object.fromEntries(entry.availableOptions),
                    }
                } else {
                    normalized[key] = entry
                }
            }
            return normalized
        }
        return config
    }

    private async calculateTotal(
        cart: ReturnType<OrderController["validateAndNormalizeCartInput"]>,
        tenantId: string,
    ) {
        const productIds = cart.map((item) => item._id)
        const productPricings = await productCacheModel
            .find({
                productId: { $in: productIds },
            })
            .lean()

        const toppingIds = cart.flatMap((item) =>
            item.chosenConfiguration.selectedToppings.map((topping) => topping.id),
        )
        const toppingPricings = await toppingCacheModel
            .find({
                toppingId: { $in: toppingIds },
            })
            .lean()

        let totalPrice = 0
        const pricedCart = cart.map((item) => {
            const cachedProduct = productPricings.find(
                (product) => String(product.productId) === item._id,
            ) as unknown as ProductPricingCache | undefined
            if (!cachedProduct) {
                throw createHttpError(400, "One or more products are not available")
            }

            const cachedConfig = this.normalizeCachedPriceConfiguration(
                cachedProduct.priceConfiguration,
            )
            if (!isPlainObject(cachedConfig)) {
                throw createHttpError(400, "Product pricing is unavailable")
            }

            const productTotal = Object.entries(
                item.chosenConfiguration.priceConfiguration,
            ).reduce((acc, [key, option]) => {
                if (!isSafeKey(key)) {
                    throw createHttpError(400, "Invalid product configuration")
                }
                const configEntry = cachedConfig[key]
                if (!isPlainObject(configEntry)) {
                    throw createHttpError(400, "Invalid product configuration")
                }
                const availableOptions = configEntry.availableOptions
                if (!isPlainObject(availableOptions)) {
                    throw createHttpError(400, "Invalid product configuration")
                }
                if (!Object.prototype.hasOwnProperty.call(availableOptions, option)) {
                    throw createHttpError(400, "Invalid product option")
                }
                const price = Number(availableOptions[option])
                if (!Number.isFinite(price) || price < 0) {
                    throw createHttpError(400, "Invalid product pricing")
                }
                return acc + price
            }, 0)

            const selectedToppings = item.chosenConfiguration.selectedToppings.map(
                (topping) => {
                    const cachedTopping = toppingPricings.find(
                        (current) => String(current.toppingId) === topping.id,
                    ) as unknown as ToppingPriceCache | undefined
                    if (!cachedTopping) {
                        throw createHttpError(400, "One or more toppings are not available")
                    }
                    if (
                        cachedTopping.tenantId !== undefined &&
                        cachedTopping.tenantId !== null &&
                        String(cachedTopping.tenantId) !== tenantId
                    ) {
                        throw createHttpError(400, "Invalid topping for this restaurant")
                    }
                    const price = Number(cachedTopping.price)
                    if (!Number.isFinite(price) || price < 0) {
                        throw createHttpError(400, "Invalid topping pricing")
                    }
                    return {
                        id: topping.id,
                        name: topping.name,
                        image: topping.image,
                        price,
                    }
                },
            )

            const toppingTotal = selectedToppings.reduce(
                (acc, topping) => acc + topping.price,
                0,
            )
            totalPrice += item.qty * (productTotal + toppingTotal)

            return {
                _id: item._id,
                name: item.name,
                image: item.image,
                qty: item.qty,
                priceConfiguration: cachedConfig,
                chosenConfiguration: {
                    priceConfiguration: item.chosenConfiguration.priceConfiguration,
                    selectedToppings,
                },
            }
        })

        if (!Number.isFinite(totalPrice) || totalPrice < 0) {
            throw createHttpError(400, "Invalid order total")
        }

        return { totalPrice, pricedCart }
    }

    create = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const auth = (req as AuthRequest).auth
            if (!auth?.sub) {
                return next(createHttpError(401, "Authentication required"))
            }

            const body = req.body || {}
            const tenantId = parseTenantId(body.tenantId)
            const address = safeString(body.address, "address", 500)
            const comment =
                body.comment === undefined || body.comment === null || body.comment === ""
                    ? undefined
                    : safeString(body.comment, "comment", 500)
            const paymentMode = body.paymentMode
            if (!Object.values(PaymentMode).includes(paymentMode)) {
                return next(createHttpError(400, "Invalid payment mode"))
            }
            if (
                body.couponCode !== undefined &&
                body.couponCode !== null &&
                typeof body.couponCode !== "string"
            ) {
                return next(createHttpError(400, "Invalid coupon code"))
            }
            const couponCode =
                typeof body.couponCode === "string" && body.couponCode.trim()
                    ? body.couponCode.trim().slice(0, 64)
                    : ""
            const cartInput = this.validateAndNormalizeCartInput(body.cart)

            const rawIdempotencyKey = req.headers["idempotency-key"]
            const idempotencyKey = Array.isArray(rawIdempotencyKey)
                ? rawIdempotencyKey[0]
                : rawIdempotencyKey
            const hasControlCharacter = (value: string) => {
                for (let i = 0; i < value.length; i += 1) {
                    const code = value.charCodeAt(i)
                    if (code <= 0x1f || code === 0x7f) return true
                }
                return false
            }
            if (
                typeof idempotencyKey !== "string" ||
                !idempotencyKey.trim() ||
                idempotencyKey.length > 200 ||
                hasControlCharacter(idempotencyKey)
            ) {
                return next(createHttpError(400, "Valid Idempotency-Key header is required"))
            }
            // Scope keys to the authenticated user so one user cannot replay or
            // probe another user's idempotency records.
            const scopedIdempotencyKey = `${auth.sub}:${idempotencyKey.trim()}`

            const customer = await this.getOrCreateCustomer(auth)

            let savedOrder: Record<string, unknown> | null = null
            let isReplay = false
            let finalTotal = 0

            const existingIdempotency = await idempotencyModel
                .findOne({ key: scopedIdempotencyKey })
                .lean()
            if (existingIdempotency?.response) {
                const existing = existingIdempotency.response as Record<string, unknown>
                if (String((existing as { customerId?: unknown }).customerId) !== String(customer._id)) {
                    return next(createHttpError(409, "Idempotency key conflict"))
                }
                savedOrder = existing
                finalTotal = Number(existing.total) || 0
                isReplay = true
            } else {
                const { totalPrice, pricedCart } = await this.calculateTotal(
                    cartInput,
                    tenantId,
                )

                let discountPercentage = 0
                if (couponCode) {
                    discountPercentage = await this.getDiscountPercentage(couponCode, tenantId)
                }
                const discountAmount = Math.round((totalPrice * discountPercentage) / 100)
                const priceAfterDiscount = totalPrice - discountAmount
                const TAXES_PERCENT = 18
                const taxes = Math.round((priceAfterDiscount * TAXES_PERCENT) / 100)
                const DELIVERY_CHARGES = 20
                finalTotal = Math.round(priceAfterDiscount + taxes + DELIVERY_CHARGES)

                const session = await mongoose.startSession()
                try {
                    let createdOrders: Array<{
                        toObject: () => Record<string, unknown>
                    }> = []
                    await session.withTransaction(async () => {
                        createdOrders = (await orderModel.create(
                            [
                                {
                                    cart: pricedCart,
                                    address,
                                    comment,
                                    customerId: customer._id,
                                    deliveryCharges: DELIVERY_CHARGES,
                                    discount: discountAmount,
                                    taxes,
                                    tenantId,
                                    total: finalTotal,
                                    paymentMode,
                                    orderStatus: OrderStatus.RECEIVED,
                                    paymentStatus: PaymentStatus.PENDING,
                                },
                            ],
                            { session },
                        )) as unknown as typeof createdOrders
                        const plainOrder = createdOrders[0]?.toObject()
                        if (!plainOrder) {
                            throw new Error("Failed to create order")
                        }
                        await idempotencyModel.create(
                            [
                                {
                                    key: scopedIdempotencyKey,
                                    response: plainOrder,
                                },
                            ],
                            { session },
                        )
                    })
                    savedOrder = createdOrders[0]?.toObject() ?? null
                } catch (err) {
                    // A concurrent request with the same key may have won the race.
                    if ((err as { code?: number }).code === 11000) {
                        const raced = await idempotencyModel
                            .findOne({ key: scopedIdempotencyKey })
                            .lean()
                        if (raced?.response) {
                            savedOrder = raced.response as Record<string, unknown>
                            finalTotal = Number(savedOrder.total) || 0
                            isReplay = true
                        }
                    }
                    if (!savedOrder) {
                        logger.error("Failed to create order", {
                            error: err instanceof Error ? err.message : String(err),
                        })
                        return next(createHttpError(500, "Failed to create order"))
                    }
                } finally {
                    await session.endSession()
                }
            }

            if (!savedOrder) {
                return next(createHttpError(500, "Failed to create order"))
            }

            const savedPaymentMode = savedOrder.paymentMode as PaymentMode
            if (!isReplay) {
                const brokerMessage = {
                    event_type: OrderEvents.ORDER_CREATE,
                    data: {
                        ...savedOrder,
                        customerId: this.getCustomerSummary(customer),
                    },
                }
                try {
                    await this.broker.sendMessage(
                        "order",
                        JSON.stringify(brokerMessage),
                        String(savedOrder._id),
                    )
                } catch (err) {
                    logger.error("Failed to publish order creation event", {
                        orderId: String(savedOrder._id),
                        error: err instanceof Error ? err.message : String(err),
                    })
                }
            }

            if (savedPaymentMode === PaymentMode.CARD) {
                const paymentSession = await this.paymentGw.createSession({
                    amount: finalTotal,
                    orderId: String(savedOrder._id),
                    tenantId,
                    currency: "inr",
                    idempotencyKey: scopedIdempotencyKey,
                })

                return res.json({
                    paymentUrl: paymentSession.paymentUrl,
                })
            }

            return res.json({
                paymentUrl: null,
            })
        } catch (err) {
            return next(err)
        }
    }

    getAll = async (req: AuthRequest, res: Response, next: NextFunction) => {
        const { role, tenant: userTenantId } = req.auth

        if (role === ROLES.CUSTOMER) {
            return next(createHttpError(403, "Not allowed."))
        }

        const rawTenantId = req.query.tenantId
        let filterTenantId: string | undefined
        if (rawTenantId !== undefined) {
            try {
                filterTenantId = parseTenantId(rawTenantId)
            } catch {
                return next(createHttpError(400, "Invalid tenantId"))
            }
        }
        const limit = parsePositiveInt(req.query.limit, "limit", MAX_PAGE_SIZE, MAX_PAGE_SIZE)
        const page = parsePositiveInt(req.query.page, "page", 1, 100000)
        const skip = (page - 1) * limit
        const selectCustomer = "firstName lastName email"

        if (role === ROLES.ADMIN) {
            const filter: Record<string, unknown> = {}
            if (filterTenantId) filter["tenantId"] = filterTenantId

            const orders = await orderModel
                .find(filter, {}, { sort: { createdAt: -1 } })
                .skip(skip)
                .limit(limit)
                .populate("customerId", selectCustomer)
                .exec()

            return res.json(orders)
        }

        if (role === ROLES.MANAGER) {
            if (!userTenantId) {
                return next(createHttpError(403, "Not allowed."))
            }
            const orders = await orderModel
                .find({ tenantId: userTenantId }, {}, { sort: { createdAt: -1 } })
                .skip(skip)
                .limit(limit)
                .populate("customerId", selectCustomer)
                .exec()

            return res.json(orders)
        }

        return next(createHttpError(403, "Not allowed."))
    }

    getMine = async (req: AuthRequest, res: Response, next: NextFunction) => {
        const { sub: userId } = req.auth

        if (!userId) {
            return next(createHttpError(400, "No userId found."))
        }

        const customer = await this.getOrCreateCustomer(req.auth)

        const limit = parsePositiveInt(req.query.limit, "limit", MAX_PAGE_SIZE, MAX_PAGE_SIZE)
        const page = parsePositiveInt(req.query.page, "page", 1, 100000)
        const skip = (page - 1) * limit

        const orders = await orderModel
            .find(
                {
                    customerId: customer._id,
                },
                { cart: 0 },
            )
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)

        return res.json(orders)
    }

    getSingle = async (req: AuthRequest, res: Response, next: NextFunction) => {
        const orderId = req.params.orderId
        if (
            typeof orderId !== "string" ||
            !mongoose.Types.ObjectId.isValid(orderId)
        ) {
            return next(createHttpError(400, "Invalid order id"))
        }

        const { sub: userId, role, tenant: tenantId } = req.auth

        const rawFields = req.query.fields
        if (rawFields !== undefined && typeof rawFields !== "string") {
            return next(createHttpError(400, "Invalid fields query"))
        }
        const fields =
            typeof rawFields === "string"
                ? rawFields
                      .split(",")
                      .map((field) => field.trim())
                      .filter((field) => field && ALLOWED_ORDER_FIELDS.has(field))
                : []

        const projection: Record<string, number> = {
            customerId: 1,
            tenantId: 1,
        }
        for (const field of fields) {
            projection[field] = 1
        }

        const order = await orderModel
            .findOne({ _id: orderId }, projection)
            .populate("customerId", "firstName lastName email")
            .exec()

        if (!order) {
            return next(createHttpError(404, "Order does not exists."))
        }

        const myRestaurantOrder = String(order.tenantId) === String(tenantId)

        if (role === ROLES.ADMIN) {
            return res.json(order)
        }

        if (role === ROLES.MANAGER && myRestaurantOrder) {
            return res.json(order)
        }

        if (role === ROLES.CUSTOMER) {
            const customer = await customerModel.findOne({ userId })
            if (!customer) {
                return next(createHttpError(400, "No customer found"))
            }
            const orderCustomerId =
                order.customerId && typeof order.customerId === "object" && "_id" in order.customerId
                    ? String((order.customerId as unknown as { _id: unknown })._id)
                    : String(order.customerId)
            if (orderCustomerId === String(customer._id)) {
                return res.json(order)
            }
        }

        return next(createHttpError(403, "Operation not permitted"))
    }

    changeStatus = async (req: AuthRequest, res: Response, next: NextFunction) => {
        const { role, tenant: tenantId } = req.auth
        const orderId = req.params.orderId
        const status = req.body?.status

        if (role !== ROLES.MANAGER && role !== ROLES.ADMIN) {
            return next(createHttpError(403, "Not allowed."))
        }
        if (
            typeof orderId !== "string" ||
            !mongoose.Types.ObjectId.isValid(orderId)
        ) {
            return next(createHttpError(400, "Invalid order id"))
        }
        if (!Object.values(OrderStatus).includes(status)) {
            return next(createHttpError(400, "Invalid order status"))
        }
        if (role === ROLES.MANAGER && !tenantId) {
            return next(createHttpError(403, "Not allowed."))
        }

        const filter =
            role === ROLES.MANAGER
                ? { _id: orderId, tenantId: String(tenantId) }
                : { _id: orderId }
        const updatedOrder = await orderModel.findOneAndUpdate(
            filter,
            { orderStatus: status },
            { new: true },
        )
        if (!updatedOrder) {
            return next(createHttpError(404, "Order not found."))
        }

        const customer = await customerModel.findById(updatedOrder.customerId)
        const brokerMessage = {
            event_type: OrderEvents.ORDER_STATUS_UPDATE,
            data: {
                ...updatedOrder.toObject(),
                customerId: this.getCustomerSummary(customer),
            },
        }

        try {
            await this.broker.sendMessage(
                "order",
                JSON.stringify(brokerMessage),
                updatedOrder._id.toString(),
            )
        } catch (err) {
            logger.error("Failed to publish order status event", {
                orderId: updatedOrder._id.toString(),
                error: err instanceof Error ? err.message : String(err),
            })
        }

        return res.json({ _id: updatedOrder._id })
    }

    private getDiscountPercentage = async (couponCode: string, tenantId: string) => {
        const numericTenant = /^\d+$/.test(tenantId) ? Number(tenantId) : tenantId
        const code = await couponModel.findOne({
            code: couponCode,
            tenantId: numericTenant as unknown as number,
        })

        if (!code) {
            return 0
        }

        const currentDate = new Date()
        const couponDate = new Date(code.validUpto)
        if (currentDate <= couponDate) {
            return code.discount
        }
        return 0
    }
}
