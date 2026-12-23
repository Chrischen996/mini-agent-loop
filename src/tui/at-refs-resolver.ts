import type { MessageContent } from "../types.ts";
import type { PermissionTurnContext } from "../permissions.ts";
import type { ToolProvider } from "../tools/types.ts";
import { parseAtRefs } from "./input-utils.ts";
import { resolveToolProvider } from "../tools/types.ts";
import { PermissionModeChangedError } from "../permissions.ts";
import { ToolExecutionBroker } from "../runtime/tool-execution-broker.ts";
import type { RuntimeExecutionContext } from "../runtime/policy-types.ts";
import { imageAttachmentToPart, loadImageAttachment } from "./image-attachments.ts";

/**
 * Resolve @file references in user input by reading file contents through tools.
 *
 * Claude-Code-style expansion: image references become multimodal image parts
 * (client-side pre-read, best-effort); text references are read through the
 * Read tool so permission policy still applies. Unreadable references keep
 * their literal @ref in the text (it is the first content part) plus a short
 * note, so the model can fall back to the read tool itself.
 */
export async function resolveAtRefs(
  text: string,
  permissionTurn: PermissionTurnContext,
  allTools: ToolProvider,
  toolExecutionBroker: ToolExecutionBroker = new ToolExecutionBroker(),
  runtimeContext?: RuntimeExecutionContext,
  cwd?: string,
): Promise<MessageContent> {
  const paths = parseAtRefs(text);
  if (paths.length === 0) return text;

  const readTool = resolveToolProvider(allTools).find((t) => t.name === "read");
  if (!readTool) return text;

  const effectiveCwd = cwd ?? runtimeContext?.cwd;
  const parts: MessageContent = [{ type: "text", text }];
  for (const p of paths) {
    // Images bypass the text read path entirely: a valid, size-capped image
    // becomes a real multimodal part instead of garbled text content.
    if (effectiveCwd) {
      try {
        const attachment = await loadImageAttachment(p, effectiveCwd);
        parts.push(await imageAttachmentToPart(attachment));
        parts.push({ type: "text", text: `\n[Image: ${p}]` });
        continue;
      } catch {
        // Not an image (or too large / unreadable): fall through to the text read.
      }
    }
    try {
      const result = await toolExecutionBroker.execute(readTool, { path: p }, {
        signal: permissionTurn.signal,
        permissionTurn,
        ...runtimeContext,
      });
      const content = typeof result.content === "string" ? result.content : "";
      parts.push({ type: "text", text: `\n\n[File: ${p}]\n\`\`\`\n${content}\n\`\`\`` });
    } catch (error) {
      if (error instanceof PermissionModeChangedError || permissionTurn.signal.aborted) throw error;
      // Keep the literal @ref (still in the first part) and tell the model why
      // the pre-read failed so it can retry with its read tool.
      parts.push({ type: "text", text: `\n[File: ${p}]\n(unreadable: ${error instanceof Error ? error.message : String(error)} — use the read tool)` });
    }
  }
  return parts;
}
