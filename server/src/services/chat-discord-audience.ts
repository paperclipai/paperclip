import { z } from "zod";

const id = z.string().regex(/^\d{17,20}$/);
const bits = z.string().regex(/^\d+$/);
const overwrite = z.object({ id, type: z.union([z.literal(0), z.literal(1)]), allow: bits, deny: bits });
const role = z.object({ id, permissions: bits });
const user = z.object({ id, bot: z.boolean().optional() });
const member = z.object({ user, roles: z.array(id) });
const channel = z.object({
  id, type: z.number().int(), guild_id: id.optional(), parent_id: id.nullable().optional(),
  permission_overwrites: z.array(overwrite).optional(), recipients: z.array(user).optional(),
});
type Role = z.infer<typeof role>;
type Member = z.infer<typeof member>;
type Channel = z.infer<typeof channel>;
const ADMIN = 1n << 3n;
const VIEW = 1n << 10n;

class AudienceUnavailable extends Error {}

function permissions(guildId: string, ownerId: string, roles: Role[], m: Member, c: Channel) {
  let base = roles.reduce((p, r) => r.id === guildId || m.roles.includes(r.id) ? p | BigInt(r.permissions) : p, 0n);
  if (m.user.id === ownerId || (base & ADMIN) !== 0n) return { value: ~0n, administrator: true };
  if (!c.permission_overwrites) throw new AudienceUnavailable("Channel permission overwrites are unavailable");
  const everyone = c.permission_overwrites.find(o => o.type === 0 && o.id === guildId);
  if (everyone) base = (base & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
  const relevant = c.permission_overwrites.filter(o => o.type === 0 && m.roles.includes(o.id) && o.id !== guildId);
  base = (base & ~relevant.reduce((p, o) => p | BigInt(o.deny), 0n)) | relevant.reduce((p, o) => p | BigInt(o.allow), 0n);
  const personal = c.permission_overwrites.find(o => o.type === 1 && o.id === m.user.id);
  if (personal) base = (base & ~BigInt(personal.deny)) | BigInt(personal.allow);
  return { value: base, administrator: false };
}

// Single destination check for the native task service. Reuse the inspection
// policy's overwrite order, without enumerating other guild members.
const activeMember = member.extend({
  pending: z.boolean().optional(),
  communication_disabled_until: z.string().datetime({offset:true}).nullish(),
});
const HISTORY = 1n << 16n;
export async function checkDiscordDestination(
  read: (path: string) => Promise<unknown>,
  target: { guildId: string; botId: string; requesterId: string; channelId: string },
) {
  const { guildId, botId, requesterId, channelId } = target;
  for (const value of [guildId, botId, requesterId, channelId]) id.parse(value);
  const reject = () => { throw new AudienceUnavailable("Discord destination unavailable"); };
  const self = user.parse(await read("/users/@me"));
  if (!self.bot || self.id !== botId || botId === requesterId) reject();
  const base = "/guilds/" + guildId;
  const guild = z.object({id, owner_id:id}).parse(await read(base));
  if (guild.id !== guildId) reject();
  const roles = z.array(role).parse(await read(base + "/roles"));
  const known = new Set(roles.map(r => r.id));
  if (!known.has(guildId) || known.size !== roles.length) reject();
  const bot = activeMember.parse(await read(base + "/members/" + botId));
  const person = activeMember.parse(await read(base + "/members/" + requesterId));
  if (bot.user.id !== botId || !bot.user.bot || person.user.id !== requesterId || person.user.bot) reject();
  const dest = channel.parse(await read("/channels/" + channelId));
  if (dest.id !== channelId || dest.type !== 0 || dest.guild_id !== guildId ||
      !dest.permission_overwrites ||
      new Set(dest.permission_overwrites.map(o => o.id)).size !== dest.permission_overwrites.length ||
      dest.permission_overwrites.some(o => o.type === 0 && !known.has(o.id))) reject();
  for (const m of [bot, person]) {
    if (m.pending || m.roles.some(r => !known.has(r)) ||
        (m.communication_disabled_until && Date.parse(m.communication_disabled_until) > Date.now())) reject();
    const needed = VIEW | HISTORY;
    if ((permissions(guildId, guild.owner_id, roles, m, dest).value & needed) !== needed) reject();
  }
}
