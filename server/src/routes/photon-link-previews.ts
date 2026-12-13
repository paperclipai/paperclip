import { Router } from "express";
import type { Db } from "@paperclipai/db";
import {
  readPhotonLinkPreviewCard,
  renderLinkPreviewCardPng,
  renderLinkPreviewHtml,
} from "../services/photon/link-preview-cards.js";
import { resolveConfiguredPublicOrigin } from "../open-graph.js";

export function photonLinkPreviewRoutes(
  db: Db,
  getPublicOrigin: () => string | null | undefined = resolveConfiguredPublicOrigin,
): Router {
  const router = Router();

  router.get("/p/:token/card.png", async (req, res, next) => {
    try {
      const card = await readPhotonLinkPreviewCard(db, req.params.token);
      if (!card) {
        res.status(404).set("X-Robots-Tag", "noindex, nofollow").end();
        return;
      }
      const png = await renderLinkPreviewCardPng(card);
      res
        .status(200)
        .set("Content-Type", "image/png")
        .set("Cache-Control", "private, max-age=300")
        .set("X-Content-Type-Options", "nosniff")
        .set("Referrer-Policy", "no-referrer")
        .set("X-Robots-Tag", "noindex, nofollow")
        .end(png);
    } catch (error) {
      next(error);
    }
  });

  router.get("/p/:token", async (req, res, next) => {
    try {
      const card = await readPhotonLinkPreviewCard(db, req.params.token);
      if (!card) {
        res
          .status(404)
          .set("Content-Type", "text/html; charset=utf-8")
          .set("Cache-Control", "no-store")
          .set("X-Robots-Tag", "noindex, nofollow")
          .end(
            '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8" /><meta name="robots" content="noindex, nofollow" /><title>Paperclip</title></head><body><a href="/">Open Paperclip</a></body></html>',
          );
        return;
      }
      const html = renderLinkPreviewHtml(
        card,
        req.params.token,
        getPublicOrigin() ?? resolveConfiguredPublicOrigin(),
      );
      res
        .status(200)
        .set("Content-Type", "text/html; charset=utf-8")
        .set("Cache-Control", "private, max-age=300")
        .set("X-Content-Type-Options", "nosniff")
        .set("Referrer-Policy", "no-referrer")
        .set("X-Robots-Tag", "noindex, nofollow")
        .end(html);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
