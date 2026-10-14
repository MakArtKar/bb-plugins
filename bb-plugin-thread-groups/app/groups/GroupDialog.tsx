import { useId, useState, type FormEvent, type RefObject } from "react";
import { Button } from "@/components/ui/button";
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { RenameDialog, useNameValidation } from "@/components/ui/rename-dialog";
import { cn } from "@/lib/utils";
import {
  GROUP_COLOR_IDS,
  GROUP_ICON_IDS,
  GROUP_LABEL_MAX_LENGTH,
  GROUP_NAME_MAX_LENGTH,
  groupTileLabel,
  type GroupColorId,
  type GroupIconId,
  type ThreadGroup,
} from "../../shared/groups.js";
import { GROUP_SWATCH_COLORS, GroupGlyph } from "./group-style.js";

export type GroupDraft = Omit<ThreadGroup, "id">;

interface GroupDialogProps {
  /** null creates a group; a group edits it. */
  group: ThreadGroup | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (draft: GroupDraft) => void;
}

export function GroupDialog({
  group,
  open,
  onOpenChange,
  onSubmit,
}: GroupDialogProps) {
  return (
    <RenameDialog open={open} onOpenChange={onOpenChange}>
      {(inputRef) =>
        open ? (
          <GroupDialogContent
            group={group}
            inputRef={inputRef}
            onSubmit={onSubmit}
          />
        ) : null
      }
    </RenameDialog>
  );
}

function GroupDialogContent({
  group,
  inputRef,
  onSubmit,
}: {
  group: ThreadGroup | null;
  inputRef: RefObject<HTMLInputElement | null>;
  onSubmit: (draft: GroupDraft) => void;
}) {
  const nameId = useId();
  const labelId = useId();
  const [name, setName] = useState(group?.name ?? "");
  const [label, setLabel] = useState(group?.label ?? "");
  const [icon, setIcon] = useState<GroupIconId>(group?.icon ?? "folder");
  const [color, setColor] = useState<GroupColorId | undefined>(group?.color);
  const { validationMessage, validate, clearMessage } = useNameValidation({
    emptyMessage: "Group name cannot be empty.",
    maxLength: {
      limit: GROUP_NAME_MAX_LENGTH,
      message: `Use at most ${GROUP_NAME_MAX_LENGTH} characters.`,
    },
  });

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedName = validate(name);
    if (trimmedName === null) return;
    const trimmedLabel = label.trim();
    onSubmit({
      name: trimmedName,
      ...(trimmedLabel ? { label: trimmedLabel } : {}),
      icon,
      ...(color !== undefined ? { color } : {}),
    });
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{group === null ? "New group" : "Edit group"}</DialogTitle>
        <DialogDescription>
          Groups split projects and threads into tiles above the list.
        </DialogDescription>
      </DialogHeader>
      <form className="space-y-4" onSubmit={handleSubmit}>
        <div className="grid grid-cols-[1fr_8rem] gap-3">
          <div className="space-y-1.5">
            <label htmlFor={nameId} className="text-xs text-muted-foreground">
              Name
            </label>
            <Input
              ref={inputRef}
              id={nameId}
              value={name}
              placeholder="ML research"
              autoCapitalize="sentences"
              autoCorrect="off"
              spellCheck={false}
              onChange={(event) => {
                setName(event.target.value);
                clearMessage();
              }}
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor={labelId} className="text-xs text-muted-foreground">
              Tile label
            </label>
            <Input
              id={labelId}
              value={label}
              maxLength={GROUP_LABEL_MAX_LENGTH}
              placeholder={groupTileLabel({ name: name || "Group" })}
              autoCorrect="off"
              spellCheck={false}
              onChange={(event) => setLabel(event.target.value)}
            />
          </div>
        </div>
        {validationMessage ? (
          <p className="text-sm text-destructive">{validationMessage}</p>
        ) : null}
        <fieldset className="space-y-1.5">
          <legend className="mb-1.5 text-xs text-muted-foreground">Icon</legend>
          <div className="grid grid-cols-8 gap-1">
            {GROUP_ICON_IDS.map((id) => (
              <button
                key={id}
                type="button"
                aria-label={id}
                aria-pressed={icon === id}
                onClick={() => setIcon(id)}
                className={cn(
                  "flex h-8 items-center justify-center rounded-md border border-transparent text-muted-foreground hover:bg-accent hover:text-foreground",
                  icon === id && "border-border bg-background text-foreground shadow-xs",
                )}
              >
                <GroupGlyph
                  icon={id}
                  color={icon === id ? color : undefined}
                />
              </button>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend className="mb-1.5 text-xs text-muted-foreground">Color</legend>
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              aria-label="No color"
              aria-pressed={color === undefined}
              onClick={() => setColor(undefined)}
              className={cn(
                "size-6 rounded-full border border-border bg-background ring-offset-2 ring-offset-background",
                color === undefined && "ring-2 ring-ring",
              )}
            />
            {GROUP_COLOR_IDS.map((id) => (
              <button
                key={id}
                type="button"
                aria-label={id}
                aria-pressed={color === id}
                onClick={() => setColor(id)}
                className={cn(
                  "size-6 rounded-full ring-offset-2 ring-offset-background",
                  GROUP_SWATCH_COLORS[id],
                  color === id && "ring-2 ring-ring",
                )}
              />
            ))}
          </div>
        </fieldset>
        <DialogFooter>
          <Button type="submit">
            {group === null ? "Create group" : "Save"}
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}
