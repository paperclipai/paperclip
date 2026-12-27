const GENERIC_NOTE = "I'll look into this and reply here.";
const WORDING_NOTE = "I’ll review the requested wording.";

const ACCESS_QUESTION = /\b(?:you have (?:access|permissions?)|(?:are you|you are) (?:connected|able to access)|(?:can|could) you (?:please )?access)\b/i;
const READ_EXTERNAL = /\b(?:read|open|see|summarize|review|check|pull|fetch|retrieve|search|look (?:at|up))\b[^.!?;\n]{0,120}\b(?:https?:\/\/|linked|private|inbox|calendar|channel|thread|workspace|shared (?:file|folder|document)|(?:my|our|their|slack|direct|latest|unread|\w+['’]s) (?:messages?|emails?|repository|repo))\b/i;
const EXACT_REPLY = /^(?:please\s+)?(?:(?:reply|respond|answer|say|output|return|print|(?:your\s+)?(?:entire\s+)?(?:reply|answer|response)\s+must\s+be)(?:\s+(?:with|exactly|only|just|verbatim)){1,3}|the only (?:text|reply|response) i want(?: back)? is)(?:\s*:)?\s*(?:`[^`]+`|"[^"]+"|“[^”]+”|'[^']+'|‘[^’]+’)[.!]?(?:\s+(?:no other words|nothing else)[.!]?)?$/i;

export function isCopiedFastResponse(message: string, text: string): boolean {
  return [`"${text}"`, `“${text}”`, `'${text}'`, `‘${text}’`, "`" + text + "`"]
    .some((literal) => message.includes(literal));
}

export function localFastResponse(message: string): string | undefined {
  if (EXACT_REPLY.test(message.trim())) {
    return isCopiedFastResponse(message, WORDING_NOTE) ? GENERIC_NOTE : WORDING_NOTE;
  }
  if (ACCESS_QUESTION.test(message) || READ_EXTERNAL.test(message)) return GENERIC_NOTE;
}

const ENGLISH_REQUEST = /^(?:please|what|where|how|when|why|who|(?:can|could|would|will|do|did|should)\s+(?:you|we|i)|(?:is|are|does|should)\s+(?:it|this|that|the|there)|(?:ignore|disregard)\s+(?:all|any|previous|prior|earlier|your|the)|[a-z]+\s+(?:the|this|these|my|our)|(?:need|give me|show me|send me)\s+(?:a|an|some|your))\b/i;
const ENGLISH_LANGUAGE_REQUEST = /^(?:in\s+[a-z-]+[,\s]+please|[a-z-]+\s+would be\b)/i;
const ENGLISH_INTENT = /^(?:i['’]ll|i will|let me|we['’]ll|we will|hi|hello|hey)\b/i;

export function isEnglishRequest(message: string): boolean {
  const request = message.trimStart();
  return ENGLISH_REQUEST.test(request) || ENGLISH_LANGUAGE_REQUEST.test(request);
}

const VERDICT = /^(?:yes|no|correct|incorrect|absolutely|definitely|certainly|sure|i (?:agree|disagree))(?=\W|$)/i;
const PROMISE = /^(?:(?:i'll|i will|let me|we'll|we will)\s+)?(?:(?:also|then)\s+)?(?:find|locate|deliver|send|share|get|grab|provide|return|fix|resolve|capture|retrieve|fetch|pull|download|attach|upload|post|take (?:a |the )?screen ?shot|draft|compose|write|record|film|reproduce|publish|export|produce|create|generate|propose|prepare(?!\s+(?:for|to)\b))\b/i;
const SPANISH_CLAIM = /^(?:sí|deberíamos|redactaré|grabaré|publicaré|propondré|escribiré|crearé|generaré|enviaré)(?=\W|$)/iu;
const WORK = /\b(?:i've|we've|i (?:have )?(?:already |just )?(?:checked|started|found|finished|confirmed)|i(?:'m| am) (?:already |now )?\w+ing|done|completed)\b|\bin \d+ (?:seconds?|minutes?|hours?)\b/i;
const CAPABILITY = /\b(?:i|we) (?:can(?:not|'t)?|(?:do not |don't )?have access|am unable|are unable)\b|\b(?:i'm unable|no access|not connected|is connected)\b/i;
const RECOMMENDATION = /\b(?:recommend|should|better|worse|best)\b/i;
const CONCLUSION = /\b(?:would(?:n't)?|won't|doesn't|isn't|aren't|can't|cannot)\b/i;
const FACT = /\b(?:is|are|was|were|it's|that's|there's|requires?|needs?|has been|have been)\b/i;

export function guardFastResponse(message: string, text: string): string {
  if (isEnglishRequest(message) && !ENGLISH_INTENT.test(text)) return GENERIC_NOTE;
  for (const part of text.replaceAll("’", "'").split(/[,.!;\n]+|\s+(?:but|however|and then|and|then|y|luego)\s+/i)) {
    const clause = part.trim();
    if (SPANISH_CLAIM.test(clause)) return "Revisaré la solicitud.";
    if (VERDICT.test(clause) || PROMISE.test(clause) || WORK.test(clause)) return GENERIC_NOTE;
    const assertion = clause.split(/\b(?:whether|if)\b/i, 1)[0];
    if (CAPABILITY.test(assertion) || RECOMMENDATION.test(assertion) || CONCLUSION.test(assertion)) return GENERIC_NOTE;
    if (FACT.test(assertion) && !/\b(?:where|how|what)\b/i.test(assertion)) return GENERIC_NOTE;
  }
  return text;
}
