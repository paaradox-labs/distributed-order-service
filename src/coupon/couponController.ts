import { Request, Response } from "express"
import type { Request as AuthRequest } from "express-jwt"
import couponModel from "./couponModel.js"
import createHttpError from "http-errors"
import { ROLES } from "../types/index.js"

const MAX_PAGE_SIZE = 100
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"])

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

const parseTenantId = (value: unknown): number => {
    if (typeof value !== "string" && typeof value !== "number") {
        throw createHttpError(400, "Invalid tenantId")
    }
    const raw = String(value)
    if (!/^\d{1,15}$/.test(raw)) {
        throw createHttpError(400, "Invalid tenantId")
    }
    const parsed = Number(raw)
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw createHttpError(400, "Invalid tenantId")
    }
    return parsed
}

const escapeRegex = (value: string) =>
    value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

export class CouponController {
    getAll = async(req: AuthRequest, res: Response) => {
        const auth = req.auth
        if (!auth || (auth.role !== ROLES.ADMIN && auth.role !== ROLES.MANAGER)) {
            throw createHttpError(403, "Not allowed.")
        }

        const {perPage, currentPage, q, tenantId} = req.query

        if (q !== undefined && typeof q !== "string") {
            throw createHttpError(400, "Invalid search query")
        }
        const search = typeof q === "string" ? q.trim() : ""
        if (search.length > 100) {
            throw createHttpError(400, "Search query is too long")
        }

        const page = parsePositiveInt(currentPage, "currentPage", 1, 100000)
        const limit = parsePositiveInt(perPage, "perPage", 6, MAX_PAGE_SIZE)
        const skip = (page - 1) * limit

        const query: Record<string, unknown> = {}

        if (search) {
            query.title = { $regex: escapeRegex(search), $options: "i" }
        }

        if (auth.role === ROLES.MANAGER) {
            if (!auth.tenant) {
                throw createHttpError(403, "Not allowed.")
            }
            query.tenantId = parseTenantId(auth.tenant)
        } else if (tenantId !== undefined) {
            query.tenantId = parseTenantId(tenantId)
        }

        const [coupons, total] = await Promise.all([
            couponModel.find(query).skip(skip).limit(limit).sort({createdAt: -1}),
            couponModel.countDocuments(query)
        ])

        return res.json({
            currentPage: page,
            perPage: limit,
            total,
            data: coupons
        })
    }

    create = async(req: AuthRequest, res: Response) => {
        const auth = req.auth
        if (!auth || (auth.role !== ROLES.ADMIN && auth.role !== ROLES.MANAGER)) {
            throw createHttpError(403, "Not allowed.")
        }
        const body = req.body
        if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw createHttpError(400, "Invalid request body")
        }
        if (Object.keys(body).some((key) => FORBIDDEN_KEYS.has(key))) {
            throw createHttpError(400, "Invalid request body")
        }
        const {title, code, validUpto, discount, tenantId} = body

        if (typeof title !== "string" || !title.trim() || title.trim().length > 100) {
            throw createHttpError(400, "Invalid coupon title")
        }
        if (typeof code !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(code.trim())) {
            throw createHttpError(400, "Invalid coupon code")
        }
        const validDate = new Date(validUpto)
        if (typeof validUpto !== "string" && typeof validUpto !== "number") {
            throw createHttpError(400, "Invalid coupon expiry date")
        }
        if (Number.isNaN(validDate.getTime())) {
            throw createHttpError(400, "Invalid coupon expiry date")
        }
        if (
            typeof discount !== "number" ||
            !Number.isFinite(discount) ||
            discount < 0 ||
            discount > 100
        ) {
            throw createHttpError(400, "Invalid coupon discount")
        }

        let resolvedTenantId: number
        if (auth.role === ROLES.MANAGER) {
            if (!auth.tenant) {
                throw createHttpError(403, "Not allowed.")
            }
            resolvedTenantId = parseTenantId(auth.tenant)
        } else {
            resolvedTenantId = parseTenantId(tenantId)
        }

        const coupon = await couponModel.create({
            title: title.trim(),
            code: code.trim(),
            discount,
            validUpto: validDate,
            tenantId: resolvedTenantId,
        })

        return res.json(coupon)
    }

    verify = async(req: Request, res: Response) => {
        const body = req.body
        if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw createHttpError(400, "Invalid request body")
        }
        const {code, tenantId} = body
        if (typeof code !== "string" || !code.trim() || code.trim().length > 64) {
            throw createHttpError(400, "Invalid coupon code")
        }
        const parsedTenantId = parseTenantId(tenantId)

        const coupon = await couponModel.findOne({
            code: code.trim(),
            tenantId: parsedTenantId,
        })

        if (!coupon) {
            throw createHttpError(400, "Coupon does not exists")
        }

        const currentDate = new Date();
        const couponDate = new Date(coupon.validUpto)

        if (currentDate <= couponDate) {
            return res.json({
                valid: true,
                discount: coupon.discount
            })
        }

        return res.json({
            valid: false,
            discount: 0
        })
    }
}
