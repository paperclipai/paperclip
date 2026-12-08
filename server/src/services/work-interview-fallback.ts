import { readFileSync } from "node:fs";

function readSkill(name: string) {
  return readFileSync(new URL(`../onboarding-assets/work-interview/${name}.md`, import.meta.url), "utf8");
}

let skills: { finder: string; research: string } | undefined;
export function workInterviewFallbackSkills() {
  return skills ??= { finder: readSkill("person-finder"), research: readSkill("person-research") };
}

// Only rule out obvious misses here. Matching an email, name fragment or domain
// is enough to pass the evidence on to the agent for a real identity judgment.
export function hasWorkIdentityClue(text: string, identity: { name: string; email: string }) {
  const normalize = (value: string) => value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  const evidence = normalize(text);
  const [local, domain] = normalize(identity.email).split("@");
  const words = normalize(identity.name).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const nameFromEmail = local.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return [domain, local, nameFromEmail, ...words].some(clue => clue && evidence.includes(clue));
}
