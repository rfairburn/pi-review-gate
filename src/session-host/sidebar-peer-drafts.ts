/**
 * The unsent text of the sidebar's Network forms: the listen address and port,
 * one Add-destination draft, and one address edit on a frozen destination.
 *
 * A draft leaves here only as a complete, validated request. Nothing is sent,
 * stored, or resolved, and the coordinator revalidates whatever is requested.
 */
import type { PeerUiHost, PeerUiSettings } from "./peer-ui-protocol";
import {
  PEER_LABEL_MAX_CODEPOINTS,
  peerHostFieldError,
  peerLabelFieldError,
  peerListenDraftFromSettings,
  peerPortFieldError,
} from "./sidebar-peer-form-rules";
import { sanitizeBounded } from "./sidebar-text";

/**
 * One bounded network field editor: an explicit listen value, exactly one part
 * of the Add-destination draft, or the edited address. A purpose never edits two.
 */
export type PeerFieldPurpose = "bind-host" | "bind-port" | "add-label" | "add-host" | "add-port" | "edit-host";

interface PeerFieldRule {
  /** The form the field belongs to; it decides the editor's header and help. */
  readonly form: "listen" | "add" | "edit";
  readonly label: string;
  /** Fixed notice after the value was kept locally; never a claim that it was sent. */
  readonly kept: string;
  readonly error: (value: string) => string | undefined;
}

export const PEER_FIELD_RULES: Readonly<Record<PeerFieldPurpose, PeerFieldRule>> = Object.freeze({
  "bind-host": {
    form: "listen",
    label: "Listen address",
    kept: "Listen address updated locally; choose Apply to request it",
    error: (value: string) => peerHostFieldError(value, "Listen address"),
  },
  "bind-port": {
    form: "listen",
    label: "Listen port",
    kept: "Listen port updated locally; choose Apply to request it",
    error: (value: string) => peerPortFieldError(value, "Listen port"),
  },
  "add-label": {
    form: "add",
    label: "Destination name",
    kept: "Destination name updated locally; choose Add destination to request it",
    error: peerLabelFieldError,
  },
  "add-host": {
    form: "add",
    label: "Host",
    kept: "Host updated locally; choose Add destination to request it",
    error: (value: string) => peerHostFieldError(value, "Destination host"),
  },
  "add-port": {
    form: "add",
    label: "Port",
    kept: "Port updated locally; choose Add destination to request it",
    error: (value: string) => peerPortFieldError(value, "Port"),
  },
  "edit-host": {
    form: "edit",
    label: "Address",
    kept: "Address updated locally; choose Save address and reconnect",
    error: (value: string) => peerHostFieldError(value, "Destination address"),
  },
});

/**
 * Frozen destination whose address is being edited: its id plus the exact saved
 * endpoint the form drew. A later snapshot never retargets it, and the request
 * carries that endpoint so the coordinator can refuse a destination that changed.
 */
export interface PeerEditTarget {
  readonly hostId: string;
  readonly label: string;
  readonly host: string;
  readonly port: number;
}

/** Every draft as one value, for drawing rows and binding what a press may send. */
export interface PeerDraftValues {
  readonly listen: { readonly host: string; readonly port: string; readonly unsaved: boolean };
  readonly add: { readonly label: string; readonly host: string; readonly port: string };
  readonly edit: { readonly target: PeerEditTarget; readonly host: string } | undefined;
}

/** A complete request, or the one fixed reason why this draft cannot be one. */
export type PeerDraftRequest<T> = { readonly error: string } | { readonly request: T };

const EMPTY_ADD: PeerDraftValues["add"] = Object.freeze({ label: "", host: "", port: "" });

export class PeerDrafts {
  /** No default port is invented here: only a KNOWN settings document suggests one. */
  private listen: PeerDraftValues["listen"] = { host: "", port: "", unsaved: false };
  private add = EMPTY_ADD;
  private edit: PeerDraftValues["edit"];

  get values(): PeerDraftValues {
    return { listen: this.listen, add: this.add, edit: this.edit };
  }

  /**
   * Follow the saved listen settings, except over an unsaved local edit. Once
   * the coordinator reports exactly the drafted value it is no longer unsaved.
   */
  observeSettings(settings: PeerUiSettings | null): void {
    if (this.listen.unsaved && !(settings !== null
      && settings.bindHost === this.listen.host.trim()
      && (settings.bindPort === null ? "" : String(settings.bindPort)) === this.listen.port.trim())) return;
    this.listen = { ...peerListenDraftFromSettings(settings), unsaved: false };
  }

  text(purpose: PeerFieldPurpose): string {
    switch (purpose) {
      case "bind-host":
        return this.listen.host;
      case "bind-port":
        return this.listen.port;
      case "add-label":
        return this.add.label;
      case "add-host":
        return this.add.host;
      case "add-port":
        return this.add.port;
      case "edit-host":
        return this.edit?.host ?? "";
    }
  }

  /** Keep one typed value, or return its fixed error and keep nothing of it. */
  keep(purpose: PeerFieldPurpose, value: string): string | undefined {
    const error = PEER_FIELD_RULES[purpose].error(value);
    if (error !== undefined) return error;
    switch (purpose) {
      case "bind-host":
        this.listen = { ...this.listen, host: value, unsaved: true };
        break;
      case "bind-port":
        this.listen = { ...this.listen, port: value, unsaved: true };
        break;
      case "add-label":
        this.add = { ...this.add, label: value };
        break;
      case "add-host":
        this.add = { ...this.add, host: value };
        break;
      case "add-port":
        this.add = { ...this.add, port: value };
        break;
      case "edit-host":
        if (this.edit !== undefined) this.edit = { ...this.edit, host: value };
        break;
    }
    return undefined;
  }

  /** Start one address edit on exactly this destination, prefilled with its saved address. */
  beginEdit(host: PeerUiHost): void {
    this.edit = {
      target: Object.freeze({
        hostId: host.id,
        label: sanitizeBounded(host.label, PEER_LABEL_MAX_CODEPOINTS),
        host: host.host,
        port: host.port,
      }),
      host: host.host,
    };
  }

  /** Discard the address edit; the destination keeps whatever the coordinator holds. */
  endEdit(): void {
    this.edit = undefined;
  }

  listenRequest(): PeerDraftRequest<{ readonly host: string; readonly port: string }> {
    const host = this.listen.host.trim();
    const port = this.listen.port.trim();
    const error = PEER_FIELD_RULES["bind-host"].error(host) ?? PEER_FIELD_RULES["bind-port"].error(port);
    return error === undefined ? { request: { host, port } } : { error };
  }

  /**
   * The whole validated Add draft, which is cleared as it is handed out. An
   * incomplete or invalid draft is refused and kept for correction.
   */
  takeAddRequest(): PeerDraftRequest<PeerDraftValues["add"]> {
    const draft = this.add;
    const error = PEER_FIELD_RULES["add-label"].error(draft.label)
      ?? PEER_FIELD_RULES["add-host"].error(draft.host)
      ?? PEER_FIELD_RULES["add-port"].error(draft.port);
    if (error !== undefined) return { error };
    this.add = EMPTY_ADD;
    return { request: draft };
  }

  /** The edited address with the frozen endpoint it was drawn with. */
  editRequest(): PeerDraftRequest<{ readonly target: PeerEditTarget; readonly host: string }> {
    const edit = this.edit;
    if (edit === undefined) return { error: "Select a destination to edit its address" };
    const error = PEER_FIELD_RULES["edit-host"].error(edit.host);
    return error === undefined ? { request: edit } : { error };
  }
}
