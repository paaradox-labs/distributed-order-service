import { NextFunction, Request, RequestHandler, Response } from "express";
import { isHttpError } from "http-errors";

export const asyncWrapper = (requestHandler: RequestHandler) => {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(requestHandler(req, res, next)).catch((err) => {
      if (isHttpError(err)) {
        return next(err);
      }
      return next(err);
    });
  };
};
