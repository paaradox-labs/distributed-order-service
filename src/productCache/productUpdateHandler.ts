import { ProductMessage } from "../types/index.js"
import productCacheModel from "./productCacheModel.js"
import logger from "../config/logger.js"

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"])

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value)

const sanitizePriceConfiguration = (value: unknown) => {
    if (!isPlainObject(value)) return null
    const result: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
        if (FORBIDDEN_KEYS.has(key) || !isPlainObject(entry)) return null
        if (!isPlainObject(entry.availableOptions)) return null
        const availableOptions: Record<string, number> = {}
        for (const [option, price] of Object.entries(entry.availableOptions)) {
            if (FORBIDDEN_KEYS.has(option)) return null
            const numericPrice = Number(price)
            if (!Number.isFinite(numericPrice) || numericPrice < 0) return null
            availableOptions[option] = numericPrice
        }
        result[key] = {
            priceType: entry.priceType === "aditional" ? "aditional" : "base",
            availableOptions,
        }
    }
    return result
}

export const handleProductUpdate = async(value: string) => {
    try {
        const product = JSON.parse(value) as Partial<ProductMessage>
        const data = product?.data
        if (!isPlainObject(data)) return
        const productId = data.id
        if (typeof productId !== "string" || !productId || productId.length > 128) return
        const priceConfiguration = sanitizePriceConfiguration(data.priceConfiguration)
        if (!priceConfiguration) return

        await productCacheModel.updateOne({
            productId,
        },
        {
            $set:{
                priceConfiguration
            }
        },{
            upsert: true
        })
    } catch (err) {
        logger.error("Failed to process product cache update", {
            error: err instanceof Error ? err.message : String(err),
        })
    }
}
