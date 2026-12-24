import { describe, it, expect } from "vitest";
import CensorService from "../CensorService.ts";

describe("CensorService", () => {
  describe("containsFlaggedWords", () => {
    it("should detect direct slurs", () => {
      expect(CensorService.containsFlaggedWords("you are a nigger")).toBe(true);
      expect(CensorService.containsFlaggedWords("stupid faggot")).toBe(true);
      expect(CensorService.containsFlaggedWords("go kys")).toBe(true);
      expect(CensorService.containsFlaggedWords("dirty spic")).toBe(true);
      expect(CensorService.containsFlaggedWords("dumb kike")).toBe(true);
    });

    it("should detect slurs embedded in sentences", () => {
      expect(CensorService.containsFlaggedWords("what a chink in armor")).toBe(
        true,
      );
      expect(
        CensorService.containsFlaggedWords("stop being a fag about it"),
      ).toBe(true);
    });

    it("should not flag clean messages", () => {
      expect(CensorService.containsFlaggedWords("hello world")).toBe(false);
      expect(
        CensorService.containsFlaggedWords("this is a normal message"),
      ).toBe(false);
      expect(CensorService.containsFlaggedWords("great game last night")).toBe(
        false,
      );
    });
  });

  describe("whitelisted words — country and demonym false positives", () => {
    it("should not flag 'nigeria' and related words", () => {
      expect(
        CensorService.containsFlaggedWords("Nigeria is in West Africa"),
      ).toBe(false);
      expect(CensorService.containsFlaggedWords("My friend is Nigerian")).toBe(
        false,
      );
      expect(CensorService.containsFlaggedWords("Nigerians are talented")).toBe(
        false,
      );
    });

    it("should not flag 'pakistan' and related words", () => {
      expect(CensorService.containsFlaggedWords("Pakistan won the match")).toBe(
        false,
      );
      expect(CensorService.containsFlaggedWords("He is Pakistani")).toBe(false);
      expect(
        CensorService.containsFlaggedWords("Pakistanis are friendly"),
      ).toBe(false);
    });

    it("should not flag 'japan' and related words", () => {
      expect(CensorService.containsFlaggedWords("Japan is beautiful")).toBe(
        false,
      );
      expect(CensorService.containsFlaggedWords("Japanese food is great")).toBe(
        false,
      );
    });
  });

  describe("whitelisted words — animal and nature false positives", () => {
    it("should not flag 'raccoon' in any spelling", () => {
      expect(
        CensorService.containsFlaggedWords(
          "Whose underwear are the racoons holding",
        ),
      ).toBe(false);
      expect(
        CensorService.containsFlaggedWords("I saw a raccoon last night"),
      ).toBe(false);
      expect(
        CensorService.containsFlaggedWords("There are raccoons in the trash"),
      ).toBe(false);
      expect(CensorService.containsFlaggedWords("A racoon stole my food")).toBe(
        false,
      );
    });

    it("should not flag 'cocoon' and its forms", () => {
      expect(
        CensorService.containsFlaggedWords("The caterpillar built a cocoon"),
      ).toBe(false);
      expect(
        CensorService.containsFlaggedWords("She cocooned herself in blankets"),
      ).toBe(false);
    });

    it("should not flag 'japonica'", () => {
      expect(
        CensorService.containsFlaggedWords("The japonica is blooming"),
      ).toBe(false);
    });

    it("should not flag coonhound or coonskin", () => {
      expect(
        CensorService.containsFlaggedWords("He wears a coonskin cap"),
      ).toBe(false);
      expect(CensorService.containsFlaggedWords("The coonhound barked")).toBe(
        false,
      );
    });
  });

  describe("whitelisted words — food and common noun false positives", () => {
    it("should not flag 'sauerkraut'", () => {
      expect(
        CensorService.containsFlaggedWords("I love sauerkraut on my hotdog"),
      ).toBe(false);
    });

    it("should not flag 'spice' and its forms", () => {
      expect(
        CensorService.containsFlaggedWords("Add some spice to the dish"),
      ).toBe(false);
      expect(
        CensorService.containsFlaggedWords("This food is very spicy"),
      ).toBe(false);
      expect(CensorService.containsFlaggedWords("I spiced the curry")).toBe(
        false,
      );
    });

    it("should not flag 'aspic' and 'allspice'", () => {
      expect(
        CensorService.containsFlaggedWords("The meat is set in aspic"),
      ).toBe(false);
      expect(
        CensorService.containsFlaggedWords("Buy some allspice at the store"),
      ).toBe(false);
    });

    it("should not flag 'custard' and 'mustard'", () => {
      expect(CensorService.containsFlaggedWords("I love custard")).toBe(false);
      expect(
        CensorService.containsFlaggedWords("Pass the mustard please"),
      ).toBe(false);
    });
  });

  describe("whitelisted words — vocabulary false positives", () => {
    it("should not flag 'enigma' and its forms", () => {
      expect(
        CensorService.containsFlaggedWords("That person is an enigma"),
      ).toBe(false);
      expect(CensorService.containsFlaggedWords("How enigmatic")).toBe(false);
    });

    it("should not flag 'denigrate' and its forms", () => {
      expect(CensorService.containsFlaggedWords("Don't denigrate others")).toBe(
        false,
      );
      expect(CensorService.containsFlaggedWords("That's denigrating")).toBe(
        false,
      );
    });

    it("should not flag 'conspicuous' and its forms", () => {
      expect(CensorService.containsFlaggedWords("It was conspicuous")).toBe(
        false,
      );
      expect(CensorService.containsFlaggedWords("She was inconspicuous")).toBe(
        false,
      );
    });

    it("should not flag 'suspicious' and its forms", () => {
      expect(CensorService.containsFlaggedWords("That's suspicious")).toBe(
        false,
      );
      expect(CensorService.containsFlaggedWords("I have a suspicion")).toBe(
        false,
      );
    });

    it("should not flag 'hospice'", () => {
      expect(CensorService.containsFlaggedWords("She works at a hospice")).toBe(
        false,
      );
    });

    it("should not flag 'jape' and its forms", () => {
      expect(CensorService.containsFlaggedWords("It was just a jape")).toBe(
        false,
      );
      expect(
        CensorService.containsFlaggedWords("He japed about the situation"),
      ).toBe(false);
    });

    it("should not flag 'despicable'", () => {
      expect(
        CensorService.containsFlaggedWords("That's despicable behavior"),
      ).toBe(false);
    });

    it("should not flag 'benign'", () => {
      expect(CensorService.containsFlaggedWords("The tumor was benign")).toBe(
        false,
      );
    });

    it("should not flag 'auspicious'", () => {
      expect(
        CensorService.containsFlaggedWords("An auspicious beginning"),
      ).toBe(false);
    });

    it("should not flag 'tycoon'", () => {
      expect(
        CensorService.containsFlaggedWords("She became a business tycoon"),
      ).toBe(false);
    });

    it("should not flag 'fagot' (bundle of sticks)", () => {
      expect(CensorService.containsFlaggedWords("A fagot of firewood")).toBe(
        false,
      );
    });

    it("should not flag 'snigger'", () => {
      expect(CensorService.containsFlaggedWords("He sniggered quietly")).toBe(
        false,
      );
    });

    it("should not flag 'niggle'", () => {
      expect(
        CensorService.containsFlaggedWords("A niggling doubt remained"),
      ).toBe(false);
    });
  });

  describe("whitelisted words — miscellaneous false positives", () => {
    it("should not flag 'swop' (British spelling of swap)", () => {
      expect(CensorService.containsFlaggedWords("Let's swop seats")).toBe(
        false,
      );
    });

    it("should not flag 'vandyke' (beard style)", () => {
      expect(
        CensorService.containsFlaggedWords("He grew a vandyke beard"),
      ).toBe(false);
    });

    it("should not flag 'dike' (embankment)", () => {
      expect(
        CensorService.containsFlaggedWords("The dike held back the flood"),
      ).toBe(false);
      expect(
        CensorService.containsFlaggedWords("They reinforced the dikes"),
      ).toBe(false);
    });

    it("should not flag 'firecracker'", () => {
      expect(
        CensorService.containsFlaggedWords("The firecrackers were loud"),
      ).toBe(false);
    });

    it("should not flag 'leotard'", () => {
      expect(CensorService.containsFlaggedWords("She wore a leotard")).toBe(
        false,
      );
    });

    it("should not flag 'tardy'", () => {
      expect(
        CensorService.containsFlaggedWords("Don't be tardy for class"),
      ).toBe(false);
    });

    it("should not flag skyscraper and related terms", () => {
      expect(
        CensorService.containsFlaggedWords("Look at that skyscraper"),
      ).toBe(false);
      expect(
        CensorService.containsFlaggedWords("There are many skyscrapers here"),
      ).toBe(false);
    });

    it("should not flag pedagogy", () => {
      expect(CensorService.containsFlaggedWords("He studies pedagogy")).toBe(
        false,
      );
    });

    it("should not flag leafage and wharfage", () => {
      expect(
        CensorService.containsFlaggedWords("The autumn leafage is beautiful"),
      ).toBe(false);
      expect(
        CensorService.containsFlaggedWords("We paid the wharfage fee"),
      ).toBe(false);
    });

    it("should not flag pachinko", () => {
      expect(
        CensorService.containsFlaggedWords("They play pachinko in Japan"),
      ).toBe(false);
    });

    it("should not flag twopence", () => {
      expect(
        CensorService.containsFlaggedWords("It only costs a twopence"),
      ).toBe(false);
    });

    it("should not flag gobbledygook", () => {
      expect(
        CensorService.containsFlaggedWords("This writing is just gobbledygook"),
      ).toBe(false);
    });
  });

  describe("digits that are digits", () => {
    it.each([
      "I make 600k a year",
      "900k views",
      "about 6000km from here",
      "born in n1994",
      "the colour is #fa6600",
      "commit fa6b2c1 broke it",
      "sent 5pics",
    ])("lets %s through", (text) => {
      expect(CensorService.containsFlaggedWords(text)).toBe(false);
      expect(CensorService.removeFlaggedWords(text)).toBe(text);
    });

    it.each([
      "f4gg0t",
      "f4gg0ts69",
      "n1gg3r",
      "ni99a",
      "n1993r",
      "k1k3",
      "c00n",
      "g00k",
      "5p1c",
      "f4g",
      "w0p",
      "ch1nk",
      "tr4nny",
      "f.a.g",
      "n*i*g*g*e*r",
      "faaaggot",
    ])("still catches %s", (text) => {
      expect(CensorService.containsFlaggedWords(`you ${text}`)).toBe(true);
      expect(CensorService.removeFlaggedWords(`you ${text}`)).not.toContain(
        text,
      );
    });
  });

  describe("ordinary words that hold a flagged one", () => {
    it.each([
      "swoop in",
      "woop woop",
      "w00p w00p",
      "swoooooping down",
      "my Maine Coon",
      "two maine coons",
      "Dagon awaits",
      "Dagoth Ur",
      "the spiciness",
      "under the auspice of",
      "doo-wop classics",
      "Dick Van Dyke",
      "a honky tonk bar",
      "spick and span",
      "splice the video, then a spliced loop and some gene-splicing",
      "the zamboni from Kilkenny",
      "Fagan and Sambora",
      "a silklike, milklike sheen",
      "inauspiciously quiet",
      "the darkliest corner",
      "a pollack fillet with fagottini",
    ])("lets %s through", (text) => {
      expect(CensorService.containsFlaggedWords(text)).toBe(false);
      expect(CensorService.removeFlaggedWords(text)).toBe(text);
    });

    it.each(["chinklike", "gooklike", "a spicklike", "ch1nklike"])(
      "catches %s, whose ending is harmless alone",
      (text) => {
        expect(CensorService.containsFlaggedWords(text)).toBe(true);
        expect(CensorService.removeFlaggedWords(text)).toMatch(/\|\|k?like$/);
      },
    );

    it.each(["spllc", "sp.lic", "kliike", "k!ke", "faggan0t", "sambo"])(
      "still catches %s beside them",
      (text) => {
        expect(CensorService.containsFlaggedWords(`splice ${text}`)).toBe(true);
      },
    );

    it("a harmless phrase does not cover the slur beside it", () => {
      expect(CensorService.containsFlaggedWords("maine coon, you coon")).toBe(
        true,
      );
    });
  });

  describe("links and Discord tokens", () => {
    // "fa9", "c00n" and "f46" are what a signature's hex reads as.
    const LINKS = [
      "https://cdn.discordapp.com/attachments/1/2/a.png?ex=1fa9&is=f46&hm=c00nfa9e",
      "https://example.com/dagon-coon-kys",
      "<:kys:123456789012345678>",
      "<@123456789012345678>",
      "</coon:123456789012345678>",
    ];

    it.each(LINKS)("does not read %s as words", (link) => {
      expect(CensorService.containsFlaggedWords(`look ${link} nice`)).toBe(
        false,
      );
    });

    it.each(LINKS)("leaves %s whole in a reply", (link) => {
      expect(CensorService.removeFlaggedWords(`look ${link} nice`)).toBe(
        `look ${link} nice`,
      );
      const censored = CensorService.removeFlaggedWords(`${link} you kike`);
      expect(censored).toContain(link);
      expect(censored).not.toContain("kike");
    });

    it.each([
      ["a labelled link", "[a page](https://example.com/a)"],
      ["one with brackets of its own", "[a](https://example.com/a_(b))"],
      ["one labelled by itself", "[https://a.example](https://a.example)"],
      ["one without a preview", "[a](<https://example.com/a>)"],
    ])("reads what is stuck to the end of %s", (_, link) => {
      expect(CensorService.containsFlaggedWords(`${link}kike`)).toBe(true);
      expect(CensorService.removeFlaggedWords(`${link}kike`)).toBe(
        `${link}||****||`,
      );
    });

    it("still reads the words around a link", () => {
      expect(
        CensorService.containsFlaggedWords("https://example.com/a you kike"),
      ).toBe(true);
      expect(
        CensorService.containsFlaggedWords("[kike](https://example.com/a)"),
      ).toBe(true);
    });
  });

  describe("removeFlaggedWords", () => {
    it("should censor slurs with spoiler-wrapped asterisks", () => {
      const result = CensorService.removeFlaggedWords("you are a nigger");
      expect(result).not.toContain("nigger");
      expect(result).toContain("||");
    });

    it("should preserve whitelisted words untouched", () => {
      const input = "Nigeria is an enigma with raccoons and spicy sauerkraut";
      const result = CensorService.removeFlaggedWords(input);
      expect(result).toBe(input);
    });

    it("should preserve the racoon misspelling untouched", () => {
      const input = "Whose underwear are the racoons holding";
      const result = CensorService.removeFlaggedWords(input);
      expect(result).toBe(input);
    });

    it("should censor slurs but keep whitelisted words in mixed messages", () => {
      const result = CensorService.removeFlaggedWords(
        "the raccoon called him a nigger",
      );
      expect(result).toContain("raccoon");
      expect(result).not.toContain("nigger");
    });
  });
});
