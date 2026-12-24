// ============================================================
// ButtonRouter — customId-prefix registry for button handlers
// ============================================================
// Replaces the inline if/else chains in luposOnInteractionCreate.
// Handlers register a customId prefix (an exact id works too) and
// the dispatcher routes the first match. Handler errors are
// contained here so a bad button can never crash the process.
// ============================================================

import type {
  ButtonInteraction,
  Client,
  StringSelectMenuInteraction,
} from "discord.js";

/** A press of a button, or a choice from a menu. */
export type RoutedInteraction = ButtonInteraction | StringSelectMenuInteraction;

export type ButtonHandler<
  Handled extends RoutedInteraction = ButtonInteraction,
> = (client: Client, interaction: Handled) => Promise<void>;

type AnyHandler = ButtonHandler<RoutedInteraction>;
const handlers: [prefix: string, handler: AnyHandler][] = [];

const ButtonRouter = {
  /**
   * Register a handler for customIds starting with `prefix`.
   * First registered match wins. Whoever registers knows by the id whether
   * a button or a menu answers.
   */
  register<Handled extends RoutedInteraction = ButtonInteraction>(
    prefix: string,
    handler: ButtonHandler<Handled>,
  ): void {
    handlers.push([prefix, handler as unknown as AnyHandler]);
  },

  /**
   * Route a button or menu interaction. Returns true if a handler matched.
   */
  async dispatch(
    client: Client,
    interaction: RoutedInteraction,
  ): Promise<boolean> {
    for (const [prefix, handler] of handlers) {
      if (interaction.customId.startsWith(prefix)) {
        try {
          await handler(client, interaction);
        } catch (error: unknown) {
          console.error(
            `❌ [ButtonRouter] Handler for "${prefix}" failed on ${interaction.customId}:`,
            error,
          );
        }
        return true;
      }
    }
    return false;
  },

  /** Test hook — clears all registered handlers. */
  _reset(): void {
    handlers.length = 0;
  },
};

export default ButtonRouter;
