import {
  Extension,
  getHTMLFromFragment,
  InputRule,
  Node,
  type Extensions,
} from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import Link from "@tiptap/extension-link";
import Image from "@tiptap/extension-image";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import Placeholder from "@tiptap/extension-placeholder";
import Table from "@tiptap/extension-table";
import TableCell from "@tiptap/extension-table-cell";
import TableHeader from "@tiptap/extension-table-header";
import TableRow from "@tiptap/extension-table-row";
import { Markdown } from "tiptap-markdown";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import {
  Fragment,
  type DOMOutputSpec,
  type Node as ProseMirrorNode,
} from "@tiptap/pm/model";
import { Suggestion, type SuggestionProps } from "@tiptap/suggestion";
import type { IconSvgElement } from "@hugeicons/react";
import BubbleChatIcon from "@hugeicons/core-free-icons/BubbleChatIcon";
import File01Icon from "@hugeicons/core-free-icons/File01Icon";
import Folder02Icon from "@hugeicons/core-free-icons/Folder02Icon";
import FolderLibraryIcon from "@hugeicons/core-free-icons/FolderLibraryIcon";
import Layers01Icon from "@hugeicons/core-free-icons/Layers01Icon";
import MagicWand01Icon from "@hugeicons/core-free-icons/MagicWand01Icon";
import PuzzleIcon from "@hugeicons/core-free-icons/PuzzleIcon";
import {
  escapeMentionLabel,
  MENTION_LINK_SCHEMES,
  parseMentionHref,
  type MentionResource,
} from "../shared/mention-links.js";

export type MentionItem =
  | { type: "task"; id: string; key: string; title: string }
  | { type: "thread"; id: string; title: string }
  | {
      /** Any other mention, stored as a `bb…://` link (see shared/mention-links). */
      type: "resource";
      id: string;
      /** Menu section the row is listed under, such as "Files" or "Linear issues". */
      group: string;
      title: string;
      subtitle?: string;
      href: string;
      label: string;
    };

/** Characters that open the mention menu: `@` for everything, `$` for skills, `#` for plugin providers that use it. */
export const MENTION_TRIGGERS = ["@", "$", "#"] as const;
export type MentionTrigger = (typeof MENTION_TRIGGERS)[number];

/** Icon drawn in a resource pill and its menu row. */
export function mentionResourceIcon(
  resource: MentionResource | null,
): IconSvgElement {
  switch (resource?.kind) {
    case "thread":
      return BubbleChatIcon;
    case "project":
      return FolderLibraryIcon;
    case "section":
      return Layers01Icon;
    case "path":
      return resource.entryKind === "directory" ? Folder02Icon : File01Icon;
    case "skill":
      return MagicWand01Icon;
    default:
      return PuzzleIcon;
  }
}

const MENTION_SCHEME = "bbtask://";
const THREAD_MENTION_SCHEME = "bbthread://";

const SVG_NS = "http://www.w3.org/2000/svg";

function svgSpecAttributes(
  attrs: Record<string, string | number>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "key") continue;
    out[key.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`)] =
      String(value);
  }
  return out;
}

function mentionIconSpec(icon: IconSvgElement): DOMOutputSpec {
  return [
    `${SVG_NS} svg`,
    {
      viewBox: "0 0 24 24",
      fill: "none",
      class: "bb-tasks-mention-icon",
      "aria-hidden": "true",
    },
    ...icon.map(([tag, attrs]): DOMOutputSpec => [
      `${SVG_NS} ${tag}`,
      svgSpecAttributes(attrs),
    ]),
  ];
}

const TightTaskList = TaskList.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      tight: {
        default: true,
        parseHTML: (element) =>
          element.getAttribute("data-tight") === "true" ||
          !element.querySelector("p"),
        renderHTML: (attributes) => ({
          "data-tight": attributes.tight ? "true" : null,
        }),
      },
    };
  },
});

const MarkdownTaskInput = Extension.create({
  name: "markdownTaskInput",
  priority: 200,
  addInputRules() {
    return [
      new InputRule({
        find: /^\s*\[([ xX]?)\]\s$/,
        handler: ({ range, match, chain }) => {
          const commands = chain().deleteRange(range).toggleTaskList();
          if (/[xX]/.test(match[1] ?? ""))
            commands.updateAttributes("taskItem", { checked: true });
          commands.run();
        },
      }),
    ];
  },
});

interface TableMarkdownState {
  out: string;
  inTable: boolean;
  write(value: string): void;
  ensureNewLine(): void;
  closeBlock(node: ProseMirrorNode): void;
  render(node: ProseMirrorNode, parent: ProseMirrorNode, index: number): void;
  renderInline(node: ProseMirrorNode): void;
}

function tableChildren(node: ProseMirrorNode): readonly ProseMirrorNode[] {
  return node.content.content;
}

function hasMergedCell(node: ProseMirrorNode): boolean {
  return node.attrs.colspan > 1 || node.attrs.rowspan > 1;
}

function isMarkdownTable(node: ProseMirrorNode): boolean {
  const [header, ...body] = tableChildren(node);
  if (!header) return false;
  if (
    tableChildren(header).some(
      (cell) =>
        cell.type.name !== "tableHeader" ||
        hasMergedCell(cell) ||
        cell.childCount > 1,
    )
  ) {
    return false;
  }
  return !body.some((row) =>
    tableChildren(row).some(
      (cell) =>
        cell.type.name === "tableHeader" ||
        hasMergedCell(cell) ||
        cell.childCount > 1,
    ),
  );
}

function renderTableCell(
  state: TableMarkdownState,
  cell: ProseMirrorNode,
): void {
  const content = cell.firstChild;
  if (!content) return;
  const start = state.out.length;
  if (content.type.name === "image") state.render(content, cell, 0);
  else if (content.childCount > 0) state.renderInline(content);
  state.out =
    state.out.slice(0, start) + state.out.slice(start).replaceAll("|", "\\|");
}

const MarkdownTable = Table.extend({
  addStorage() {
    return {
      markdown: {
        serialize(state: TableMarkdownState, node: ProseMirrorNode) {
          if (!isMarkdownTable(node)) {
            state.write(
              getHTMLFromFragment(Fragment.from(node), node.type.schema),
            );
            state.closeBlock(node);
            return;
          }

          state.inTable = true;
          node.forEach((row, _offset, rowIndex) => {
            state.write("| ");
            row.forEach((cell, _cellOffset, cellIndex) => {
              if (cellIndex > 0) state.write(" | ");
              renderTableCell(state, cell);
            });
            state.write(" |");
            state.ensureNewLine();
            if (rowIndex === 0) {
              state.write(
                `| ${Array.from({ length: row.childCount }, () => "---").join(" | ")} |`,
              );
              state.ensureNewLine();
            }
          });
          state.closeBlock(node);
          state.inTable = false;
        },
        parse: {},
      },
    };
  },
});

function createMentionNode({
  name,
  idAttribute,
  dataAttribute,
  scheme,
  className,
  role,
  icon,
}: {
  name: string;
  idAttribute: "key" | "threadId";
  dataAttribute: string;
  scheme: string;
  className: string;
  role?: string;
  icon?: IconSvgElement;
}) {
  return Node.create({
    name,
    group: "inline",
    inline: true,
    atom: true,
    selectable: true,
    addAttributes() {
      return {
        [idAttribute]: { default: "" },
        label: { default: "" },
      };
    },
    parseHTML() {
      return [
        {
          tag: `span[${dataAttribute}]`,
          getAttrs: (element) => {
            const id = element.getAttribute(dataAttribute) ?? "";
            return id
              ? { [idAttribute]: id, label: element.textContent || id }
              : false;
          },
        },
        {
          tag: `a[href^="${scheme}"]`,
          priority: 100,
          getAttrs: (element) => {
            const href = element.getAttribute("href") ?? "";
            const id = href.slice(scheme.length);
            return id
              ? { [idAttribute]: id, label: element.textContent || id }
              : false;
          },
        },
      ];
    },
    renderHTML({ node }) {
      const id = String(node.attrs[idAttribute]);
      return [
        "span",
        { [dataAttribute]: id, class: className, ...(role ? { role } : {}) },
        ...(icon ? [mentionIconSpec(icon)] : []),
        String(node.attrs.label || id),
      ];
    },
    renderText({ node }) {
      return String(node.attrs.label || node.attrs[idAttribute]);
    },
    addStorage() {
      return {
        markdown: {
          serialize(
            state: { write(value: string): void },
            node: { attrs: Record<string, string> },
          ) {
            const id = node.attrs[idAttribute];
            state.write(
              `[${escapeMentionLabel(node.attrs.label || id)}](${scheme}${id})`,
            );
          },
        },
      };
    },
  });
}

const TaskMention = createMentionNode({
  name: "taskMention",
  idAttribute: "key",
  dataAttribute: "data-task-mention",
  scheme: MENTION_SCHEME,
  className: "bb-tasks-mention",
});

const ThreadMention = createMentionNode({
  name: "threadMention",
  idAttribute: "threadId",
  dataAttribute: "data-thread-mention",
  scheme: THREAD_MENTION_SCHEME,
  className: "bb-tasks-mention bb-tasks-thread-mention",
  role: "link",
  icon: BubbleChatIcon,
});

/** Pills for projects, sections, files, skills, and other plugins' items. */
const ResourceMention = Node.create({
  name: "resourceMention",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      href: { default: "" },
      label: { default: "" },
    };
  },
  parseHTML() {
    const resourceHref = (href: string) => {
      const resource = parseMentionHref(href);
      return resource && resource.kind !== "task" && resource.kind !== "thread"
        ? resource
        : null;
    };
    return [
      {
        tag: "span[data-bb-mention]",
        getAttrs: (element) => {
          const href = element.getAttribute("data-bb-mention") ?? "";
          return resourceHref(href)
            ? { href, label: element.textContent ?? "" }
            : false;
        },
      },
      ...MENTION_LINK_SCHEMES.map((scheme) => ({
        tag: `a[href^="${scheme}"]`,
        priority: 100,
        getAttrs: (element: HTMLElement) => {
          const href = element.getAttribute("href") ?? "";
          return resourceHref(href)
            ? { href, label: element.textContent ?? "" }
            : false;
        },
      })),
    ];
  },
  renderHTML({ node }) {
    const href = String(node.attrs.href);
    const resource = parseMentionHref(href);
    const label = String(node.attrs.label || href);
    return [
      "span",
      {
        "data-bb-mention": href,
        "data-mention-kind": resource?.kind ?? "plugin",
        class: "bb-tasks-mention bb-tasks-resource-mention",
        ...(resource?.kind === "project" ? { role: "link" } : {}),
        ...(resource?.kind === "path" ? { title: resource.path } : {}),
      },
      mentionIconSpec(mentionResourceIcon(resource)),
      label,
    ];
  },
  renderText({ node }) {
    return String(node.attrs.label || node.attrs.href);
  },
  addStorage() {
    return {
      markdown: {
        serialize(
          state: { write(value: string): void },
          node: { attrs: Record<string, string> },
        ) {
          const href = node.attrs.href ?? "";
          state.write(`[${escapeMentionLabel(node.attrs.label || href)}](${href})`);
        },
      },
    };
  },
});

const TrailingParagraph = Extension.create({
  name: "trailingParagraph",
  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin({
        key: new PluginKey("trailingParagraph"),
        appendTransaction: (_transactions, _oldState, newState) => {
          if (!editor.isEditable) return null;
          const last = newState.doc.lastChild;
          const paragraph = newState.schema.nodes.paragraph;
          if (!paragraph || !last || !last.type.isLeaf) return null;
          return newState.tr.insert(
            newState.doc.content.size,
            paragraph.create(),
          );
        },
      }),
    ];
  },
});

export interface MentionSuggestionHandle {
  getItems(query: string, trigger: MentionTrigger): Promise<MentionItem[]>;
  onChange(props: SuggestionProps<MentionItem, MentionItem>): void;
  onExit(): void;
  onKeyDown(event: KeyboardEvent): boolean;
}

const MentionSuggestion = Extension.create<{
  handle: MentionSuggestionHandle | null;
}>({
  name: "taskMentionSuggestion",
  addOptions() {
    return { handle: null };
  },
  addProseMirrorPlugins() {
    const handle = this.options.handle;
    if (!handle) return [];
    return MENTION_TRIGGERS.map((trigger) =>
      Suggestion<MentionItem, MentionItem>({
        editor: this.editor,
        char: trigger,
        pluginKey: new PluginKey(
          trigger === "@"
            ? "taskMentionSuggestion"
            : `taskMentionSuggestion${trigger.charCodeAt(0)}`,
        ),
        items: ({ query }) => handle.getItems(query, trigger),
        command: ({ editor, range, props }) => {
          const node =
            props.type === "thread"
              ? {
                  type: ThreadMention.name,
                  attrs: { threadId: props.id, label: props.title },
                }
              : props.type === "resource"
                ? {
                    type: ResourceMention.name,
                    attrs: { href: props.href, label: props.label },
                  }
                : {
                    type: TaskMention.name,
                    attrs: { key: props.key, label: props.key },
                  };
          editor
            .chain()
            .focus()
            .insertContentAt(range, [node, { type: "text", text: " " }])
            .run();
        },
        render: () => ({
          onStart: (props) => handle.onChange(props),
          onUpdate: (props) => handle.onChange(props),
          onExit: () => handle.onExit(),
          onKeyDown: (props) => handle.onKeyDown(props.event),
        }),
      }),
    );
  },
});

export function createEditorExtensions(options?: {
  placeholder?: () => string;
  mentionHandle?: MentionSuggestionHandle;
}): Extensions {
  return [
    StarterKit,
    Link.configure({ openOnClick: false, autolink: true }),
    Image.configure({ allowBase64: false }),
    TightTaskList,
    TaskItem.configure({ nested: true }),
    MarkdownTable.configure({ renderWrapper: true }),
    TableRow,
    TableHeader,
    TableCell,
    MarkdownTaskInput,
    TaskMention,
    ThreadMention,
    ResourceMention,
    TrailingParagraph,
    MentionSuggestion.configure({
      handle: options?.mentionHandle ?? null,
    }),
    Placeholder.configure({
      placeholder: () => options?.placeholder?.() ?? "",
    }),
    Markdown.configure({
      html: true,
      tightLists: true,
      bulletListMarker: "-",
      linkify: true,
      transformPastedText: true,
    }),
  ];
}
