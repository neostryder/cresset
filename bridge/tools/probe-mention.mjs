// The probe sends a real message, so it belongs in a test chat.
//   docker compose cp tools/probe-mention.mjs chat-bridge:/app/tools/probe-mention.mjs && docker compose exec -T chat-bridge node tools/probe-mention.mjs <address> <name>
// It reads the BlueBubbles settings from the container's environment and prints no secret.
import { BlueBubbles, mentionParts } from "../src/bluebubbles.mjs";

const need = (name) => {
  if (!process.env[name]) throw new Error(`${name} is not set`);
  return process.env[name];
};
const bb = new BlueBubbles({ url: need("BLUEBUBBLES_URL"), password: need("BLUEBUBBLES_PASSWORD"), accessId: process.env.BLUEBUBBLES_ACCESS_ID, accessSecret: process.env.BLUEBUBBLES_ACCESS_SECRET });
const chatGuid = need("IMESSAGE_CHAT_GUID");
const [address, name = "alice"] = process.argv.slice(2);
if (!address) throw new Error("usage: probe-mention.mjs <address> [name]");

const chat = await bb.chat(chatGuid);
console.log("participants:", (chat?.participants ?? []).map((person) => person.address).join(", "));

const head = "Mention probe:";
const text = `${head} hey ${name}, this should be a real mention.`;
const start = text.indexOf(name);
const mentions = [{ start, length: name.length, address }];
const formatting = [{ start: 0, length: head.length, styles: ["bold"] }];
console.log("parts:", JSON.stringify(mentionParts(text, mentions, formatting)));
const sent = await bb.sendText(chatGuid, text, { formatting, mentions });
const guid = sent?.data?.guid;
console.log("sent guid:", guid);
await new Promise((resolve) => setTimeout(resolve, 2500));
const back = await bb.json(`/api/v1/message/${encodeURIComponent(guid)}?with=attributedBody`);
const body = back.data?.attributedBody?.[0];
console.log("text:", JSON.stringify(back.data?.text));
console.log("runs:", JSON.stringify(body?.runs));
