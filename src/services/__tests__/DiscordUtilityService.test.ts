const DiscordUtilityService = (await import("../DiscordUtilityService.ts"))
  .default;

describe("DiscordUtilityService - Pure Functions", () => {
  describe("getUsernameNoSpaces", () => {
    test("should return the username if available", () => {
      const mockMessage = { author: { username: "TestUser" } };
      expect(DiscordUtilityService.getUsernameNoSpaces(mockMessage)).toBe(
        "TestUser",
      );
    });

    test("should return default if author is undefined", () => {
      expect(DiscordUtilityService.getUsernameNoSpaces({})).toBe("default");
      expect(DiscordUtilityService.getUsernameNoSpaces(null)).toBe("default");
    });
  });

  describe("getNameFromUser", () => {
    test("should return displayName first", () => {
      const mockUser = {
        displayName: "DisplayTest",
        username: "TestUser",
        globalName: "GlobalTest",
      };
      expect(DiscordUtilityService.getNameFromUser(mockUser)).toBe(
        "DisplayTest",
      );
    });

    test("should return globalName second if displayName missing", () => {
      const mockUser = { username: "TestUser", globalName: "GlobalTest" };
      expect(DiscordUtilityService.getNameFromUser(mockUser)).toBe(
        "GlobalTest",
      );
    });

    test("should return username third if displayName and globalName missing", () => {
      const mockUser = { username: "TestUser" };
      expect(DiscordUtilityService.getNameFromUser(mockUser)).toBe("TestUser");
    });

    test("should return undefined if user is not provided", () => {
      expect(DiscordUtilityService.getNameFromUser(null)).toBeUndefined();
    });
  });

  describe("getDisplayNameFromUserOrMember", () => {
    test("should return user displayName", () => {
      const mockData = {
        user: { displayName: "UserDisplay" },
      };
      expect(
        DiscordUtilityService.getDisplayNameFromUserOrMember(mockData),
      ).toBe("UserDisplay");
    });

    test("should return member displayName if user is missing", () => {
      const mockData = {
        member: { displayName: "MemberDisplay" },
      };
      expect(
        DiscordUtilityService.getDisplayNameFromUserOrMember(mockData),
      ).toBe("MemberDisplay");
    });

    test("should return null if neither has displayName", () => {
      const mockData = {
        user: { username: "TestUser" },
        member: { nickname: "NickName" },
      };
      expect(
        DiscordUtilityService.getDisplayNameFromUserOrMember(mockData),
      ).toBeNull();
    });

    test("should return null if input object is empty", () => {
      expect(
        DiscordUtilityService.getDisplayNameFromUserOrMember({}),
      ).toBeNull();
    });
  });
});

describe("deletions, which Discord sends one by one or as a purge", () => {
  const listenersAfter = (register: (client: never) => unknown) => {
    const events: string[] = [];
    register({ on: (event: string) => events.push(event) } as never);
    return events.sort();
  };

  it("are both heard by whoever archives them and by whoever forgets them", () => {
    const both = ["messageDelete", "messageDeleteBulk"];
    expect(
      listenersAfter((client) =>
        DiscordUtilityService.onEventMessageDelete(
          client,
          {} as never,
          vi.fn(),
        ),
      ),
    ).toEqual(both);
    expect(
      listenersAfter((client) =>
        DiscordUtilityService.onEventMessageDeleteForget(client),
      ),
    ).toEqual(both);
  });
});
