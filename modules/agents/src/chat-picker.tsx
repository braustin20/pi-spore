import { useApi } from "@pi-spore/module-api";
import { MODEL_TIERS, ModelList, parse } from "@pi-spore/shared";
import {
  Button,
  cn,
  Dialog,
  ModelPickerList,
  Notice,
  type PickerModel,
  Popover,
  usePhone,
} from "@pi-spore/ui";
import { Box, ChevronDown, ChevronLeft, ChevronRight, Search, Shuffle, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Effort, effortName } from "./effort.js";
import { type PageState, routedModel } from "./page-state.js";
import "./chat-picker.css";

const keyOf = (model: PickerModel) => `${model.provider}/${model.id}`;
const nameOf = (model: PickerModel) =>
  keyOf(model) === "spore/auto" ? "Auto" : (model.name ?? model.id);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const reveal = (row: HTMLSpanElement | null) => row?.scrollIntoView({ block: "nearest" });

function modelRow(model: PickerModel, highlighted = false) {
  const Icon = keyOf(model) === "spore/auto" ? Shuffle : Box;
  return (
    <span
      ref={highlighted ? reveal : undefined}
      className="flex min-w-0 flex-1 scroll-my-3 items-center gap-3 text-left whitespace-normal"
    >
      <Icon aria-hidden="true" className="size-4 shrink-0 text-accent-strong" />
      <span className="min-w-0">
        {nameOf(model)}
        <span className="mt-0.5 block text-xs font-normal text-muted">{keyOf(model)}</span>
      </span>
    </span>
  );
}

function useChoices(path: string, model: string, open: boolean) {
  const api = useApi();
  const [attempt, setAttempt] = useState(0);
  const request = `${path}:${model}:${attempt}`;
  const [result, setResult] = useState<{ request: string; list?: ModelList; error?: string }>();
  useEffect(() => {
    if (!open) return;
    let current = true;
    setResult(undefined);
    api
      .get(`${path}/models`)
      .then((body) => {
        if (current) setResult({ request, list: parse(ModelList, body, "models") });
      })
      .catch((error: unknown) => {
        if (current) setResult({ request, error: message(error) });
      });
    return () => {
      current = false;
    };
  }, [api, open, path, request]);
  return {
    ...(result?.request === request ? result : undefined),
    retry: () => setAttempt(attempt + 1),
  };
}

export function ChatPicker({
  state,
  agentId,
  active,
}: {
  state: PageState;
  agentId: string;
  active: boolean;
}) {
  const api = useApi();
  const phone = usePhone();
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<{
    previousModel: string;
    previousLevel: string | undefined;
    nextLevel?: string;
  }>();
  const [failure, setFailure] = useState<string>();
  const search = useRef<HTMLInputElement>(null);
  const row = useRef<HTMLButtonElement>(null);
  const path = `agents/${agentId}`;
  const key = state.model ? keyOf(state.model) : "";
  const { list, error, retry } = useChoices(path, key, open && active);
  const model = list?.models.find((item) => keyOf(item) === key) ?? state.model;
  const name = model ? nameOf(model) : "Model";
  const level = state.thinkingLevel;
  const fixed = state.agent?.kind === "stage";
  const last = key === "spore/auto" ? routedModel(state) : undefined;
  const locked = !active || !!pending || !list;
  const browsing = all && !!list && (!pending || pending.previousModel === key);
  const title = browsing ? "All models" : "This chat";
  const label = `${name}${key ? ` (${key})` : ""}${level ? ` · ${effortName(level)}` : ""}`;

  useLayoutEffect(() => {
    if (open) (browsing ? search : row).current?.focus();
  }, [open, browsing]);

  // The response and the confirmed configuration on the chat stream can arrive in either order.
  useEffect(() => {
    if (!pending || saving) return;
    if (pending.previousModel !== key || (pending.nextLevel && pending.previousLevel !== level)) {
      setPending(undefined);
    }
  }, [saving, pending, key, level]);

  async function save(change: { model: string } | { level: string }) {
    if (locked) return;
    if ("model" in change && change.model === key) {
      setAll(false);
      return;
    }
    setPending({
      previousModel: key,
      previousLevel: level,
      ...("level" in change && { nextLevel: change.level }),
    });
    setSaving(true);
    setFailure(undefined);
    try {
      if ("model" in change) {
        const [provider, ...id] = change.model.split("/");
        await api.send("POST", `${path}/model`, { provider, modelId: id.join("/") });
        setAll(false);
      } else {
        await api.send("POST", `${path}/thinking`, change);
      }
    } catch (error) {
      setFailure(`Could not change ${"model" in change ? "model" : "effort"}: ${message(error)}`);
      setPending(undefined);
    } finally {
      setSaving(false);
    }
  }

  const trigger = (
    <Button
      disabled={!active}
      title={label}
      aria-label={`Model and effort: ${label}`}
      className="h-9 max-w-full bg-transparent px-2.5 font-normal md:max-w-[min(100%,444px)]"
    >
      <span className="truncate">{name}</span>
      {level && <span className="shrink-0">· {effortName(level)}</span>}
      <ChevronDown aria-hidden="true" />
    </Button>
  );
  const Title = phone ? Dialog.Title : Popover.Title;
  const hide = () => {
    setOpen(false);
    setAll(false);
    setFailure(undefined);
  };
  if (open && !active) hide();
  const body = open && (
    <>
      {phone && <div className="mx-auto mt-3 h-1 w-10 shrink-0 rounded-full bg-muted" />}
      <header className="my-2 flex shrink-0 items-center justify-between md:my-3">
        <div className="size-8 max-md:size-11">
          {browsing && (
            <Button variant="ghost" size="icon" aria-label="Back" onClick={() => setAll(false)}>
              <ChevronLeft />
            </Button>
          )}
        </div>
        <Title className="text-base font-bold">{title}</Title>
        <Button variant="ghost" size="icon" aria-label="Close" onClick={hide}>
          <X />
        </Button>
      </header>
      {failure && (
        <Notice tone="fail" className="mb-2">
          {failure}
        </Notice>
      )}
      {pending && (
        <p role="status" className="mb-2 text-muted">
          Changing {pending.nextLevel ? "effort" : "model"}…
        </p>
      )}
      {browsing ? (
        <div
          inert={locked}
          className="chat-model-list relative -mx-4 min-h-0 min-w-0 overflow-y-auto px-4 pt-1"
        >
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-3.5 left-7 size-4 text-muted max-md:top-4.5"
          />
          <ModelPickerList
            value={key}
            models={list.models}
            tiers={MODEL_TIERS}
            tierError={list.tierError}
            searchRef={search}
            renderModel={modelRow}
            onPick={(model) => void save({ model })}
          />
        </div>
      ) : (
        <>
          <button
            type="button"
            ref={row}
            disabled={fixed}
            aria-disabled={locked || fixed}
            onClick={() => !locked && setAll(true)}
            className={cn(
              "flex min-h-17.5 w-full shrink-0 items-center gap-2 rounded-2xl border border-muted/30 bg-muted/15 p-3 text-base font-bold",
              !fixed && "cursor-pointer hover:border-accent-strong",
            )}
          >
            {model ? modelRow(model) : <span className="flex-1 text-left">Choose a model</span>}
            {!fixed && (
              <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-accent-strong" />
            )}
          </button>
          {fixed && <p className="mt-2 text-muted">The pipeline fixes this stage’s model.</p>}
          {key === "spore/auto" && (
            <div className="mt-2.5 px-1 text-[13px] text-muted">
              Auto routes each request separately.
              {last && keyOf(last) !== key && (
                <p>
                  Last reply: {keyOf(last)}
                  {last.thinkingLevel && ` · ${effortName(last.thinkingLevel)}`}
                </p>
              )}
            </div>
          )}
          {error ? (
            <Notice tone="fail" className="mt-4">
              Could not load models and effort: {error}{" "}
              <Button size="sm" onClick={retry}>
                Retry
              </Button>
            </Notice>
          ) : list ? (
            <Effort
              key={key}
              levels={list.thinkingLevels}
              value={level}
              pending={pending?.previousModel === key ? pending.nextLevel : undefined}
              disabled={locked}
              onPick={(level) => void save({ level })}
            />
          ) : (
            <p role="status" className="mt-4 text-muted">
              Loading models and effort…
            </p>
          )}
          <p className="mt-5 border-t border-line pt-3.5 text-[13px] text-muted">
            Role settings apply to new chats.
          </p>
        </>
      )}
    </>
  );

  const surface =
    "chat-picker z-50 flex flex-col overflow-y-auto overscroll-contain border border-line bg-panel px-4 pb-5 text-sm text-fg shadow-xl [overflow-wrap:anywhere]";
  const props = {
    open: open && active,
    onOpenChange: (next: boolean) => (next ? setOpen(true) : hide()),
  };
  return phone ? (
    <Dialog.Root {...props}>
      <Dialog.Trigger asChild>{trigger}</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-bg/75" />
        <Dialog.Content
          aria-describedby={undefined}
          className={cn(
            surface,
            "fixed inset-x-0 bottom-[calc(100%_-_var(--app-height,100dvh)_-_var(--app-top,0px))] max-h-[calc(var(--app-height,100dvh)_-_1rem)] rounded-t-3xl pb-[max(1.25rem,env(safe-area-inset-bottom))]",
          )}
        >
          {body}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  ) : (
    <Popover.Root {...props}>
      <Popover.Trigger asChild>{trigger}</Popover.Trigger>
      <Popover.Anchor className="absolute inset-x-0 top-0" />
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="start"
          sideOffset={10}
          collisionPadding={8}
          className={cn(
            surface,
            "max-h-[var(--radix-popover-content-available-height)] w-[444px] max-w-[calc(100vw-1rem)] rounded-2xl",
          )}
        >
          {body}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
