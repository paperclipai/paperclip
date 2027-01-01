export interface EmojiEntry {
  emoji: string;
  name: string;
}

const EMOJI_SOURCE = `👍 thumbs up|➕ plus|❤️ heart love|🎉 tada party celebrate|👀 eyes look|😄 smile happy|🚀 rocket launch ship|✅ check done
👎 thumbs down|🔥 fire hot|💯 hundred|🙏 pray thanks|👏 clap|🙌 raised hands|💪 muscle strong|🤝 handshake deal|👋 wave hello|✌️ peace|🤞 fingers crossed|👌 ok
😀 grin|😂 joy laugh|😊 blush|😍 heart eyes|🤔 thinking|😅 sweat smile|😎 cool sunglasses|😢 cry sad|😡 angry|😱 scream|🥳 party face|😴 sleep|🤯 mind blown|🙃 upside down|😬 grimace|🤖 robot
⭐ star|✨ sparkles|⚡ zap lightning|💡 idea bulb|📌 pin|📎 paperclip|📝 memo note|📅 calendar date|📈 chart up|📉 chart down|📦 package|🔒 lock|🔑 key|🔍 search|🔗 link|🛠️ tools|⚙️ gear settings|🧪 test tube experiment|🐛 bug|🧹 broom clean
⚠️ warning|❗ exclamation|❓ question|❌ cross no|⛔ no entry|🚧 construction|🛑 stop|🟢 green circle|🟡 yellow circle|🔴 red circle|⏳ hourglass wait|⏰ alarm clock|🎯 target goal|🏁 finish flag|🏆 trophy|🥇 gold medal
☕ coffee|🍕 pizza|🎂 cake|🌱 seedling grow|🌍 earth world|☀️ sun|🌙 moon|🌈 rainbow|🎵 music|🎁 gift|💰 money|💬 speech comment|📣 megaphone announce|🧠 brain|👑 crown|🎨 art palette`;

export const EMOJI: EmojiEntry[] = EMOJI_SOURCE.split(/[|\n]/).map((entry) => {
  const [emoji, ...words] = entry.split(" ");
  return { emoji: emoji!, name: words.join(" ") };
});

export const QUICK_REACTIONS = EMOJI.slice(0, 8);

export function searchEmoji(query: string): EmojiEntry[] {
  const needle = query.toLowerCase().replace(/[_+-]/g, " ").trim();
  if (!needle) return EMOJI;
  return EMOJI.filter(({ name }) => name.split(" ").some((word) => word.startsWith(needle)) || name.startsWith(needle));
}

export function isEmojiOnly(text: string): boolean {
  return /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\u200d|\ufe0f)+$/u.test(text.trim()) && !/^[\d#*]+$/.test(text.trim());
}
