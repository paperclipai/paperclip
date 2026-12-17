import { Router } from "express";
import type { Db } from "@paperclipai/db";
import {
  readPhotonLinkPreviewCard,
  renderLinkPreviewCardPng,
  renderLinkPreviewHtml,
} from "../services/photon/link-preview-cards.js";
import { resolveConfiguredPublicOrigin } from "../open-graph.js";
import { buildStandaloneHtmlContentSecurityPolicy } from "../ui-content-security-policy.js";

const NOT_FOUND_PREVIEW_HTML =
  '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8" /><meta name="robots" content="noindex, nofollow" /><title>Paperclip</title></head><body><a href="/">Open Paperclip</a></body></html>';

export function photonLinkPreviewRoutes(
  db: Db,
  getPublicOrigin: () => string | null | undefined = resolveConfiguredPublicOrigin,
): Router {
  const router = Router();

  router.get("/p/:token/card.png", async (req, res, next) => {
    try {
      const resolved = await readPhotonLinkPreviewCard(db, req.params.token);
      if (!resolved || resolved.previewExpired) {
        res
          .status(404)
          .set("Cache-Control", "no-store")
          .set("X-Content-Type-Options", "nosniff")
          .set("X-Frame-Options", "DENY")
          .set("Referrer-Policy", "no-referrer")
          .set("X-Robots-Tag", "noindex, nofollow")
          .end();
        return;
      }
      const png = await renderLinkPreviewCardPng(resolved.card);
      res
        .status(200)
        .set("Content-Type", "image/png")
        .set("Cache-Control", "private, max-age=300")
        .set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
        .set("X-Content-Type-Options", "nosniff")
        .set("X-Frame-Options", "DENY")
        .set("Referrer-Policy", "no-referrer")
        .set("X-Robots-Tag", "noindex, nofollow")
        .end(png);
    } catch (error) {
      next(error);
    }
  });

  router.get("/p/:token", async (req, res, next) => {
    try {
      const resolved = await readPhotonLinkPreviewCard(db, req.params.token);
      if (!resolved) {
        res
          .status(404)
          .set("Content-Type", "text/html; charset=utf-8")
          .set("Cache-Control", "no-store")
          .set(
            "Content-Security-Policy",
            buildStandaloneHtmlContentSecurityPolicy(NOT_FOUND_PREVIEW_HTML),
          )
          .set("X-Content-Type-Options", "nosniff")
          .set("X-Frame-Options", "DENY")
          .set("Referrer-Policy", "no-referrer")
          .set("X-Robots-Tag", "noindex, nofollow")
          .end(NOT_FOUND_PREVIEW_HTML);
        return;
      }
      if (resolved.previewExpired) {
        res
          .status(302)
          .set("Location", resolved.card.destinationPath)
          .set("Cache-Control", "no-store")
          .set("X-Content-Type-Options", "nosniff")
          .set("X-Frame-Options", "DENY")
          .set("Referrer-Policy", "no-referrer")
          .set("X-Robots-Tag", "noindex, nofollow")
          .end();
        return;
      }
      const html = renderLinkPreviewHtml(
        resolved.card,
        req.params.token,
        getPublicOrigin() ?? resolveConfiguredPublicOrigin(),
      );
      res
        .status(200)
        .set("Content-Type", "text/html; charset=utf-8")
        .set("Cache-Control", "private, max-age=300")
        .set(
          "Content-Security-Policy",
          buildStandaloneHtmlContentSecurityPolicy(html, {
            allowInlineStyleAttributes: true,
          }),
        )
        .set("X-Content-Type-Options", "nosniff")
        .set("X-Frame-Options", "DENY")
        .set("Referrer-Policy", "no-referrer")
        .set("X-Robots-Tag", "noindex, nofollow")
        .end(html);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
