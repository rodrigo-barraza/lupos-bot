import { describe, expect, it } from "vitest";
import { fixBareMentions } from "#root/utilities/strings.ts";

const ID = "124296008548089858";

describe("fixBareMentions", () => {
  it.each([
    [`hey @${ID}!`, `hey <@${ID}>!`],
    [`hey ${ID}> you`, `hey <@${ID}> you`],
    [`(@${ID}, @${ID})`, `(<@${ID}>, <@${ID}>)`],
    [`nice <kek:${ID}>`, `nice <:kek:${ID}>`],
  ])("repairs %s", (broken, repaired) => {
    expect(fixBareMentions(broken)).toBe(repaired);
  });

  it.each([
    `<@${ID}>`,
    `<@!${ID}>`,
    `<@&${ID}>`,
    `<#${ID}>`,
    `<:kek:${ID}>`,
    `<a:party:${ID}>`,
    `</poll create:${ID}>`,
    "<t:1766534400:R>",
    `https://discord.com/channels/${ID}/${ID}/${ID}`,
    `<https://discord.com/channels/${ID}/${ID}>`,
    `https://example.com/@${ID}`,
    `order number ${ID}`,
  ])("leaves %s as it is", (text) => {
    expect(fixBareMentions(text)).toBe(text);
    expect(fixBareMentions(`a${text} ${text}, b`)).toBe(`a${text} ${text}, b`);
  });
});
