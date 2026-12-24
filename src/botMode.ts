/**
 * What this process was started to do (`mode=…`). Undefined is the default:
 * everything in one process, whether `mode=default` says so or nothing does.
 */
const wanted = process.argv
  .slice(2)
  .find((argument) => argument.startsWith("mode="))
  ?.split("=")[1];

export const mode = wanted === "default" ? undefined : wanted;
