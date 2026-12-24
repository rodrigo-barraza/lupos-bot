// The HTTP surface: the settings and guild routes, and nothing that spends
// the bot's money for whoever asks.

const router = vi.hoisted(() => ({ get: vi.fn(), use: vi.fn() }));

vi.mock("express", () => {
  // Must be a real function so `new express.Router()` works
  function Router() {
    return router;
  }
  return { default: { Router }, Router };
});
// The real modules build their own express Router at import
const guildRoutes = vi.hoisted(() => vi.fn());
const settingsRoutes = vi.hoisted(() => vi.fn());
vi.mock("../../routes/GuildRoutes", () => ({ default: guildRoutes }));
vi.mock("../../routes/SettingsRoutes", () => ({ default: settingsRoutes }));

const { default: routes } = await import("../services.ts");

describe("services.js (Express Routes)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("mounts the settings routes before the guild routes", () => {
    expect(routes()).toBe(router);
    expect(router.use.mock.calls).toEqual([
      ["/", settingsRoutes],
      ["/", guildRoutes],
    ]);
  });

  test("offers no route of its own, transcription of any address included", () => {
    routes();
    expect(router.get).not.toHaveBeenCalled();
  });
});
