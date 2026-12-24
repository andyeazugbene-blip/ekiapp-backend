import { Router } from "express";

import { authenticate } from "../../middlewares/authenticate";
import { AppError } from "../../shared/errors/app-error";
import { asyncHandler } from "../../shared/utils/async-handler";
import { completeUpload, requestUploadUrl } from "./uploads.controller";

export const uploadsRouter = Router();

// Stand-in storage for local work and tests. On the live site it doesn't exist.
uploadsRouter.use(["/mock-upload", "/mock-download"], (_req, _res, next) => {
  next(process.env.NODE_ENV === "production" ? new AppError("Not found", 404) : undefined);
});

uploadsRouter.put("/mock-upload", (_req, res) => {
  res.status(200).send();
});

uploadsRouter.get("/mock-download", (_req, res) => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  res.setHeader("Content-Type", "image/png");
  res.status(200).send(png);
});

uploadsRouter.use(authenticate);

// Request a presigned upload URL
uploadsRouter.post("/request-url", asyncHandler(requestUploadUrl));
uploadsRouter.post("/complete", asyncHandler(completeUpload));
