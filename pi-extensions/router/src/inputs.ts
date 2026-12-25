import { access, constants, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { JevAnswers } from "./jev.js";
import type { RouterRequest } from "./router.js";
import type { RouterSettings } from "./settings.js";

const IMAGE = /\.(?:png|jpe?g|webp|gif|bmp)$/i;
const SOURCE =
  /\.(?:[cm]?[jt]sx?|css|scss|html?|vue|svelte|svg|cs|uxml|uss|prefab|unity|shader|swift|kt|dart)$/i;

export function hasImages({ messages }: RouterRequest) {
  return messages.some(
    ({ content }) => Array.isArray(content) && content.some((part) => part.type === "image"),
  );
}

/** Check only declared inputs. Neither the classifier nor the routing record gets file contents. */
export async function reviewedInputs(
  cwd: string,
  brief: string,
  countedFiles: string[],
  jev: JevAnswers,
  settings: RouterSettings,
): Promise<"text" | "image" | "missing reference"> {
  const { textInputs, imageInputs } = jev;
  if (
    textInputs === undefined ||
    imageInputs === undefined ||
    Math.max(textInputs, imageInputs) < settings.threshold
  )
    return "missing reference";
  let image = imageInputs >= textInputs;
  let adaptation = false;
  const root = await realpath(cwd);
  const declarations = brief.matchAll(/^[ \t]*(Component|Approved mockup|Reference):(.*)$/gim);
  for (const [, label = "", value = ""] of declarations) {
    const file = value.trim();
    if (!countedFiles.includes(file) || isAbsolute(file) || file.split("/").includes(".."))
      return "missing reference";
    try {
      const path = resolve(root, file);
      if ((await realpath(path)) !== path || !(await stat(path)).size) return "missing reference";
      await access(path, constants.R_OK);
    } catch {
      return "missing reference";
    }
    const kind = label.toLowerCase();
    if (kind === "component" && !SOURCE.test(file)) return "missing reference";
    if (kind === "approved mockup" && !IMAGE.test(file)) return "missing reference";
    if (kind !== "reference") adaptation = true;
    else if (
      !IMAGE.test(file) &&
      !SOURCE.test(file) &&
      !/\.(?:md|txt|json|ya?ml|toml|xml|csv|sql|py|go|rs|java|rb|c|cpp|h)$/i.test(file)
    )
      return "missing reference";
    image ||= IMAGE.test(file);
  }
  if (jev.visual < settings.heavyThreshold && !adaptation) return "missing reference";
  return image ? "image" : "text";
}
