import { ButtonComponent, Modal, Setting, setIcon } from "obsidian";
import type NaitFlowPlugin from "./main";
import { t } from "./i18n";
import { protectImportBackdrop, showImportResultCounts } from "./import-modal";
import { ImportDownloadError } from "./importer";
import { NotionPreview, prepareNotionApi } from "./notion-api";

export class NotionImportSettings {
  private modal?: NotionImportModal;
  private disposed = false;

  constructor(private readonly plugin: NaitFlowPlugin, parent: HTMLElement) {
    new Setting(parent).setName(t("notionImport")).setDesc(t("notionImportDesc"))
      .addButton((button) => {
        button.setButtonText(t("importStart")).onClick(() => {
          if (this.modal || this.disposed) return;
          this.modal = new NotionImportModal(this.plugin, () => {
            this.modal = undefined;
            if (!this.disposed && button.buttonEl.isConnected) button.buttonEl.focus();
          });
          this.modal.open();
        });
      });
  }

  dispose(): void {
    this.disposed = true;
    this.modal?.close();
    this.modal = undefined;
  }
}

class NotionImportModal extends Modal {
  private backdrop?: AbortController;
  private form?: NotionImportForm;

  constructor(private readonly plugin: NaitFlowPlugin, private readonly closed: () => void) {
    super(plugin.app);
  }

  override onOpen(): void {
    this.backdrop = protectImportBackdrop(this);
    this.modalEl.addClass("naitflow-modal", "naitflow-notion-modal");
    this.setTitle(t("notionImport"));
    this.form = new NotionImportForm(this.plugin, this.contentEl);
  }

  override onClose(): void {
    this.backdrop?.abort();
    this.form?.dispose();
    this.form = undefined;
    this.contentEl.empty();
    this.closed();
  }
}

class NotionImportForm {
  private controller?: AbortController;
  private preview?: NotionPreview;
  private busy = false;
  private disposed = false;
  private token!: HTMLInputElement;
  private page!: HTMLInputElement;
  private destination!: HTMLInputElement;
  private start!: ButtonComponent;
  private cancel!: ButtonComponent;
  private retryHint!: HTMLElement;
  private status!: HTMLElement;
  private progressTrack!: HTMLElement;
  private progressBar!: HTMLElement;
  private transferReport!: HTMLElement;

  constructor(private readonly plugin: NaitFlowPlugin, parent: HTMLElement) {
    const panel = parent.createDiv("naitflow-notion-panel");
    const steps = panel.createEl("ol", { cls: "naitflow-notion-help naitflow-buildin-steps" });
    const create = steps.createEl("li");
    create.createEl("a", { cls: "naitflow-buildin-step-title", text: t("notionCreateIntegration"),
      href: "https://www.notion.so/developers/connections",
      attr: { target: "_blank", rel: "noopener noreferrer" } });
    const checklist = create.createEl("ul", { cls: "naitflow-buildin-checklist" });
    checklist.createEl("li", { text: t("notionNewConnection") });
    const name = checklist.createEl("li").createDiv("naitflow-buildin-address");
    name.createSpan({ text: t("notionConnectionName") });
    name.createEl("code", { text: "NaitFlow" });
    this.addCopyNameButton(name, "NaitFlow");
    checklist.createEl("li", { text: t("notionConnectionAuth") });
    checklist.createEl("li", { text: t("notionConnectionCreate") });
    const configuration = steps.createEl("li");
    configuration.createEl("strong", { cls: "naitflow-buildin-step-title", text: t("notionConfiguration") });
    const capabilities = configuration.createEl("ul", { cls: "naitflow-buildin-checklist" });
    capabilities.createEl("li", { text: t("notionConfigurationConnection") });
    for (const [type, group, choice] of [
      ["checkbox", "notionContentCapabilities", "notionReadContent"],
      ["radio", "notionUserCapabilities", "notionNoUserInformation"]
    ] as const) {
      const permission = capabilities.createEl("li").createEl("label", { cls: "naitflow-buildin-permission" });
      permission.createSpan({ text: t(group) });
      const input = permission.createEl("input", { type });
      input.checked = true;
      input.disabled = true;
      permission.createSpan({ text: t(choice) });
    }
    const source = steps.createEl("li");
    source.createEl("strong", { cls: "naitflow-buildin-step-title", text: t("notionPrepareSourceHint") });
    const sourceExample = source.createDiv("naitflow-buildin-address");
    const importPageName = "NaitFlow Import";
    sourceExample.createSpan({ text: t("notionPrepareSourceExample") });
    sourceExample.createEl("code", { text: importPageName });
    this.addCopyNameButton(sourceExample, importPageName);
    const connect = steps.createEl("li");
    connect.createEl("strong", { cls: "naitflow-buildin-step-title", text: t("notionConnectStep") });
    connect.createDiv({ text: t("notionConnectHint") });
    connect.createDiv({ text: t("notionConnectMenu") });
    const importStep = steps.createEl("li");
    importStep.createEl("strong", { cls: "naitflow-buildin-step-title", text: t("notionCheckStep") });
    importStep.createDiv({ text: t("notionCheckHint") });
    this.token = this.field(importStep, t("notionToken"), "password", t("notionTokenHint"));
    this.token.setAttribute("aria-describedby", "naitflow-notion-token-help");
    importStep.createDiv({ cls: "naitflow-notion-help", text: t("notionTokenHelp"),
      attr: { id: "naitflow-notion-token-help" } });
    this.token.autocomplete = "off";
    this.token.spellcheck = false;
    this.page = this.field(importStep, t("notionSourcePage"), "text", "https://www.notion.so/…");
    const defaultDestination = "_notion_api";
    this.destination = this.field(importStep, t("importDestination"), "text", defaultDestination);
    this.destination.value = defaultDestination;
    for (const input of [this.token, this.page]) input.oninput = () => {
      this.invalidate();
      this.controls(false);
    };
    const actions = importStep.createDiv("naitflow-notion-actions");
    this.start = new ButtonComponent(actions).setButtonText(t("importStart")).setCta().setDisabled(true).onClick(() => void this.run());
    this.cancel = new ButtonComponent(actions).setButtonText(t("cancel")).setDisabled(true).onClick(() => this.clear());
    this.retryHint = importStep.createDiv({ cls: "naitflow-notion-help naitflow-notion-retry-hint",
      text: t("notionRetryAttachmentsHint"), attr: { hidden: "" } });
    this.progressTrack = importStep.createDiv({ cls: "naitflow-import-progress-track naitflow-notion-progress-track",
      attr: { hidden: "", "aria-hidden": "true" } });
    this.progressBar = this.progressTrack.createDiv("naitflow-import-progress-bar");
    this.status = importStep.createDiv({ cls: "naitflow-notion-status", attr: { role: "status", "aria-live": "polite" } });
    this.transferReport = importStep.createDiv("naitflow-notion-results naitflow-notion-transfer-report");
    const limitations = importStep.createEl("details", { cls: "naitflow-notion-help naitflow-notion-import-scope" });
    limitations.createEl("summary", { text: t("notionLimitations") });
    const scope = limitations.createEl("ul", { cls: "naitflow-buildin-checklist" });
    for (const key of ["notionScope", "notionScopeExcluded"] as const) {
      scope.createEl("li", { text: t(key) });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
    this.token.oninput = null;
    this.page.oninput = null;
  }

  private addCopyNameButton(row: HTMLElement, value: string): void {
    const copy = new ButtonComponent(row).setButtonText(t("notionCopyName"));
    copy.onClick(async () => {
      try {
        if (!this.copyFromSelection(row, value)) {
          const view = row.ownerDocument.defaultView ?? window;
          await view.navigator.clipboard.writeText(value);
        }
        if (!this.disposed) copy.setButtonText(t("copied"));
      } catch {
        if (!this.disposed) copy.setButtonText(t("copyFailed"));
      }
    });
  }

  private copyFromSelection(row: HTMLElement, value: string): boolean {
    const document = row.ownerDocument;
    const focused = document.activeElement as HTMLElement | null;
    const field = row.createEl("textarea", { cls: "naitflow-notion-copy-field", attr: { tabindex: "-1", readonly: "" } });
    field.value = value;
    try {
      field.focus({ preventScroll: true });
      field.select();
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      field.remove();
      focused?.focus({ preventScroll: true });
    }
  }

  private field(parent: HTMLElement, label: string, type: string, placeholder: string): HTMLInputElement {
    const row = parent.createEl("label", { cls: "naitflow-notion-field" });
    row.createSpan({ text: label });
    return row.createEl("input", { type, placeholder, attr: { spellcheck: "false" } });
  }

  private invalidate(): void {
    this.controller?.abort();
    void this.preview?.plan.close();
    this.preview = undefined;
    this.retryHint.hidden = true;
    this.transferReport.empty();
    this.status.empty();
    this.status.removeClass("is-ready");
    this.start.setButtonText(t("importStart"));
  }

  private clear(): void {
    this.invalidate();
    this.token.value = "";
    // The pending operation owns busy until its in-flight request settles.
    this.status.setText(this.busy ? t("notionCancelling") : "");
    this.cancel.setDisabled(true);
    if (!this.busy) this.controls(false);
  }

  private controls(busy: boolean): void {
    this.busy = busy;
    this.token.disabled = busy;
    this.page.disabled = busy;
    this.destination.disabled = busy;
    this.start.setDisabled(busy || !this.token.value.trim() || !this.page.value.trim());
    this.cancel.setDisabled(!busy);
  }

  private resultBody(kind: "success" | "warning" | "error"): HTMLElement {
    this.status.empty();
    this.status.toggleClass("is-ready", kind === "success");
    const heading = this.status.createDiv(`naitflow-notion-result-heading is-${kind}`);
    const icon = heading.createSpan({ attr: { "aria-hidden": "true" } });
    const icons = { success: "circle-check-big", warning: "triangle-alert", error: "circle-x" };
    setIcon(icon, icons[kind]);
    heading.createSpan({ text: t(kind === "error" ? "notionImportFailed" : "notionImported") });
    return this.status.createDiv("naitflow-notion-result-body");
  }

  private async run(): Promise<void> {
    if (this.busy || this.disposed || !this.token.value.trim() || !this.page.value.trim()) return;
    if (!this.preview) {
      this.controller?.abort();
      this.controller = new AbortController();
    }
    const signal = this.controller!.signal;
    this.transferReport.empty();
    this.status.removeClass("is-ready");
    this.retryHint.hidden = true;
    this.controls(true);
    this.progressTrack.hidden = false;
    this.progressBar.style.width = "0%";
    let writing = false;
    try {
      if (!this.preview) {
        let pagesRead = 0;
        this.status.setText(t("notionReading"));
        const preview = await prepareNotionApi(this.plugin.app, this.token.value, this.page.value, signal,
          (label) => {
            if (signal.aborted || this.disposed) return;
            this.status.setText(label);
            // The total is unknown during traversal. Reserve the midpoint for a completed plan.
            pagesRead++;
            this.progressBar.style.width = `${48 * pagesRead / (pagesRead + 30)}%`;
          });
        if (signal.aborted || this.disposed) { await preview.plan.close(); return; }
        this.preview = preview;
      }
      const preview = this.preview;
      this.progressBar.style.width = "50%";
      writing = true;
      this.status.setText(t("importing"));
      const result = await preview.plan.execute(this.destination.value, ({ current, total, label }) => {
        if (!this.disposed && !signal.aborted) {
          this.progressBar.style.width = `${total ? 50 + current / total * 50 : 50}%`;
          this.status.setText(`${current}/${total} · ${label}`);
        }
      });
      if (this.disposed || signal.aborted) return;
      this.plugin.refreshUi();
      const failures = result.attachmentFailures ?? [];
      const body = this.resultBody(failures.length ? "warning" : "success");
      showImportResultCounts(body, [
        [t("notionImportedPages"), result.pages],
        [t("notionImportedAttachments"), result.attachments]
      ]);
      if (failures.length) {
        const count = failures.length;
        body.createDiv({ text: t("notionMissingAttachments", { count }) });
        const details = this.transferReport.createEl("details");
        details.createEl("summary", { text: t("notionFailedAttachmentDetails", { count }) });
        const list = details.createEl("ul");
        for (const failure of failures) {
          list.createEl("li", { text: `${failure.path} · ${attachmentErrorLabel(failure.error)}` });
        }
        this.retryHint.hidden = false;
        this.start.setButtonText(t("notionRetryAttachments"));
        return;
      }
      await preview.plan.close();
      this.preview = undefined;
      this.token.value = "";
      this.start.setButtonText(t("importStart"));
    } catch (error) {
      if (!this.disposed && !signal.aborted) {
        const message = notionImportError(error);
        this.resultBody("error").setText(this.preview ? `${message} ${t("notionRetry")}` : message);
      }
    } finally {
      this.progressTrack.hidden = true;
      if (!this.disposed) {
        if (signal.aborted) this.status.setText(t(writing ? "notionCancelled" : "notionCancelledBeforeWrite"));
        this.controls(false);
      }
    }
  }
}

function attachmentErrorLabel(error: ImportDownloadError): string {
  switch (error.reason) {
    case "http": return `HTTP ${error.status}`;
    case "network": return t("notionNetworkError");
    case "size": return t("notionMediaSizeError");
    case "html": return t("notionMediaHtml");
    case "url": return t("notionMediaUrl");
    case "source": return t("notionMediaSource");
  }
}

export function notionImportError(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  const keys: Record<string, Parameters<typeof t>[0]> = {
    "notion-page-id": "notionPageInvalid", "notion-auth": "notionAuthError", "notion-access": "notionAccessError",
    "notion-network": "notionNetworkError", "notion-rate": "notionRateError", "notion-limit": "notionLimitError",
    "notion-media": "notionMediaError", "notion-media-size": "notionMediaSizeError", "notion-cancelled": "notionCancelled",
    "destination-empty": "importDestinationEmpty", "destination-exists": "notionDestinationConflict"
  };
  return t(keys[code] ?? "notionRequestError");
}
