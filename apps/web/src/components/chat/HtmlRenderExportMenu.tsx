import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { htmlRenderFileName } from "@t3tools/shared/htmlRender";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, T, useGT, useMessages } from "gt-react";
import { CopyIcon, DownloadIcon, ImageDownIcon, Loader2Icon } from "lucide-react";
import { useState } from "react";

import { useHtmlRenderTheme } from "~/hooks/useHtmlRenderTheme";
import { assetEnvironment } from "~/state/assets";
import { useAtomCommand } from "~/state/use-atom-command";
import { focusedClipboard } from "~/threadPopoutStore";

import { downloadMedia, readMediaPng } from "../media/mediaContent";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";

export function HtmlRenderExportMenu(props: {
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
  readonly title: string;
  readonly width: number;
  readonly variant: "glass" | "overlay";
  readonly size: "icon-xs" | "icon-sm";
  readonly tooltipSide?: "top" | "bottom" | "left" | "right";
  readonly menuSide?: "top" | "bottom";
}) {
  const gt = useGT();
  const m = useMessages();
  const theme = useHtmlRenderTheme();
  const exportHtmlRenderPng = useAtomCommand(assetEnvironment.exportHtmlRenderPng, {
    reportFailure: false,
  });
  const [exporting, setExporting] = useState(false);

  const canCopyImage =
    typeof window !== "undefined" &&
    (window.desktopBridge !== undefined ||
      (Boolean(focusedClipboard()?.write) && typeof ClipboardItem !== "undefined"));

  const renderPng = async () => {
    const result = await exportHtmlRenderPng({
      environmentId: props.environmentId,
      input: {
        attachmentId: props.attachmentId,
        width: Math.round(props.width),
        theme,
      },
    });
    if (result._tag === "Failure") {
      throw squashAtomCommandFailure(result);
    }
    return {
      dataUrl: `data:image/png;base64,${result.value.pngBase64}`,
      truncated: result.value.contentHeight > result.value.capturedHeight,
      capturedHeight: result.value.capturedHeight,
    };
  };

  const runAction = (action: "save" | "copy") => {
    if (exporting) return;
    setExporting(true);
    const progressToast = toastManager.add({
      type: "loading",
      title: action === "save" ? m(msg("Exporting image…")) : m(msg("Copying image…")),
    });

    const execute = async () => {
      if (action === "save") {
        const rendered = await renderPng();
        await downloadMedia(
          rendered.dataUrl,
          htmlRenderFileName(props.title).replace(/\.html$/i, ".png"),
        );
        return rendered;
      }
      const desktop = typeof window === "undefined" ? undefined : window.desktopBridge;
      if (desktop) {
        const rendered = await renderPng();
        const png = await readMediaPng(rendered.dataUrl);
        await desktop.writeClipboardPng(new Uint8Array(await png.arrayBuffer()));
        return rendered;
      }
      // Start the clipboard write synchronously inside the click gesture; rendering finishes asynchronously.
      const renderedPromise = renderPng();
      const pngBlobPromise = renderedPromise.then((rendered) => readMediaPng(rendered.dataUrl));
      await focusedClipboard()!.write([new ClipboardItem({ "image/png": pngBlobPromise })]);
      return await renderedPromise;
    };

    void settlePromise(execute).then((outcome) => {
      setExporting(false);
      if (AsyncResult.isFailure(outcome)) {
        const error = squashAtomCommandFailure(outcome);
        toastManager.update(progressToast, {
          type: "error",
          title:
            action === "save" ? m(msg("Could not export image")) : m(msg("Could not copy image")),
          description:
            thrownErrorMessage(error, m) ?? m(msg("Failed to render the HTML widget as PNG.")),
        });
        return;
      }
      const { truncated, capturedHeight } = outcome.value;
      if (truncated) {
        toastManager.update(progressToast, {
          type: "info",
          title:
            action === "save"
              ? m(msg("Image saved (height capped)"))
              : m(msg("Image copied (height capped)")),
          description: gt`Exported up to the ${{ capturedHeight }}px height limit.`,
        });
      } else if (action === "copy") {
        toastManager.update(progressToast, {
          type: "success",
          title: m(msg("Image copied")),
        });
      } else {
        toastManager.close(progressToast);
      }
    });
  };

  const label = gt`Export as image`;
  const iconClassName = props.size === "icon-xs" ? "size-3.5" : "size-4";

  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <Button
                type="button"
                aria-label={label}
                size={props.size}
                variant={props.variant}
                disabled={exporting}
                data-exporting={exporting ? "" : undefined}
              />
            }
          />
        }
        label={label}
        side={props.tooltipSide ?? "left"}
      >
        {exporting ? (
          <Loader2Icon className={`${iconClassName} animate-spin`} />
        ) : (
          <ImageDownIcon className={iconClassName} />
        )}
      </SharedTooltipTrigger>
      <MenuPopup align="end" side={props.menuSide ?? "bottom"} width="content">
        <MenuItem disabled={exporting} onClick={() => runAction("save")}>
          <DownloadIcon className="size-3.5" />
          <T>Save as PNG</T>
        </MenuItem>
        <MenuItem disabled={exporting || !canCopyImage} onClick={() => runAction("copy")}>
          <CopyIcon className="size-3.5" />
          <T>Copy image</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
