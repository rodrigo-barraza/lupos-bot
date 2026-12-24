const CurrentService = (await import("../CurrentService.ts"))
  .default;

describe("CurrentService", () => {
  beforeEach(() => {
    // Reset all states
    CurrentService.setUser(null);
    CurrentService.setMessage(null);
    CurrentService.setStartTime(null);
    CurrentService.setEndTime(null);
    CurrentService.clearTraceId();
  });

  test("should handle user and message getters/setters", () => {
    CurrentService.setUser("testUser");
    expect(CurrentService.getUser()).toBe("testUser");

    CurrentService.setMessage("testMessage");
    expect(CurrentService.getMessage()).toBe("testMessage");
  });

  test("should handle time getters/setters", () => {
    CurrentService.setStartTime("10:00");
    expect(CurrentService.getStartTime()).toBe("10:00");

    CurrentService.setEndTime("11:00");
    expect(CurrentService.getEndTime()).toBe("11:00");
  });

  test("should handle the trace id", () => {
    CurrentService.setTraceId("trace-1");
    expect(CurrentService.getTraceId()).toBe("trace-1");

    CurrentService.clearTraceId();
    expect(CurrentService.getTraceId()).toBeNull();
  });
});
