import { ToppingMessage } from "../types/index.js";
import toppingCacheModel from "./toppingCacheModel.js";
import logger from "../config/logger.js";

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value)

export const handleToppingUpdate = async (value: string) => {
  try {
    const topping = JSON.parse(value) as Partial<ToppingMessage>;
    const data = topping?.data;
    if (!isPlainObject(data)) return;
    const toppingId = data.id;
    const price = Number(data.price);
    const tenantId = data.tenantId;
    if (
      typeof toppingId !== "string" ||
      !toppingId ||
      toppingId.length > 128 ||
      !Number.isFinite(price) ||
      price < 0 ||
      (typeof tenantId !== "string" && typeof tenantId !== "number") ||
      !/^\d{1,15}$/.test(String(tenantId))
    ) {
      return;
    }

    await toppingCacheModel.updateOne(
      {
        toppingId,
      },
      {
        $set: {
          price,
          tenantId: String(tenantId),
        },
      },
      { upsert: true },
    );
  } catch (err) {
    logger.error("Failed to process topping cache update", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
