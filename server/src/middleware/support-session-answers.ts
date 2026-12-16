import type { RequestHandler } from "express";
import type { Db } from "@paperclipai/db";
import { isCloudSupportSession, withoutNestedRunText } from "../services/cloud-support-session.js";

/**
 * Filters every JSON answer to a Paperclip support session. Other sessions
 * pass straight through. Streams, downloads and WebSockets do not use
 * `res.json`, so each of those applies the support rules itself.
 */
export function supportSessionAnswers(db: Pick<Db, "select">): RequestHandler {
  return (req, res, next) => {
    if (!isCloudSupportSession(req.actor)) return next();
    const send = res.json.bind(res);
    res.json = (answer) => {
      // An answer that cannot be filtered is not sent.
      withoutNestedRunText(db, req.actor, answer).then(send).catch((error: unknown) => {
        res.json = send;
        next(error);
      });
      return res;
    };
    next();
  };
}
