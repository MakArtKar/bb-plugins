import {
  Bot,
  BookOpen,
  Brain,
  Briefcase,
  CalendarDays,
  Camera,
  Code,
  Coffee,
  Dumbbell,
  FileText,
  FlaskConical,
  Folder,
  Gamepad2,
  Globe,
  GraduationCap,
  Heart,
  House,
  Layers,
  Leaf,
  Lightbulb,
  Mail,
  Music,
  Palette,
  Plane,
  Rocket,
  ShoppingCart,
  SquareTerminal,
  Star,
  Sun,
  Users,
  Wallet,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import type {
  GroupColorId,
  GroupIconId,
  ThreadGroup,
} from "../../shared/groups.js";

export const GROUP_ICONS: Record<GroupIconId, LucideIcon> = {
  flask: FlaskConical,
  brain: Brain,
  "file-text": FileText,
  book: BookOpen,
  "graduation-cap": GraduationCap,
  briefcase: Briefcase,
  sun: Sun,
  calendar: CalendarDays,
  house: House,
  heart: Heart,
  wrench: Wrench,
  code: Code,
  terminal: SquareTerminal,
  bot: Bot,
  rocket: Rocket,
  lightbulb: Lightbulb,
  star: Star,
  globe: Globe,
  users: Users,
  mail: Mail,
  wallet: Wallet,
  cart: ShoppingCart,
  plane: Plane,
  dumbbell: Dumbbell,
  music: Music,
  camera: Camera,
  palette: Palette,
  gamepad: Gamepad2,
  leaf: Leaf,
  coffee: Coffee,
  folder: Folder,
  layers: Layers,
};

/** Full class names so the build's Tailwind pass emits them. */
export const GROUP_TEXT_COLORS: Record<GroupColorId, string> = {
  gray: "text-muted-foreground",
  blue: "text-blue-500",
  sky: "text-sky-500",
  teal: "text-teal-500",
  green: "text-green-500",
  lime: "text-lime-500",
  amber: "text-amber-500",
  orange: "text-orange-500",
  red: "text-red-500",
  pink: "text-pink-500",
  violet: "text-violet-500",
  indigo: "text-indigo-500",
};

export const GROUP_SWATCH_COLORS: Record<GroupColorId, string> = {
  gray: "bg-muted-foreground",
  blue: "bg-blue-500",
  sky: "bg-sky-500",
  teal: "bg-teal-500",
  green: "bg-green-500",
  lime: "bg-lime-500",
  amber: "bg-amber-500",
  orange: "bg-orange-500",
  red: "bg-red-500",
  pink: "bg-pink-500",
  violet: "bg-violet-500",
  indigo: "bg-indigo-500",
};

export function GroupGlyph({
  icon,
  color,
  className,
}: {
  icon: GroupIconId;
  color?: GroupColorId;
  className?: string;
}) {
  const Glyph = GROUP_ICONS[icon];
  return (
    <Glyph
      aria-hidden="true"
      strokeWidth={1.75}
      className={cn(
        "size-4 shrink-0",
        color !== undefined && GROUP_TEXT_COLORS[color],
        className,
      )}
    />
  );
}

export function ThreadGroupGlyph({
  group,
  className,
}: {
  group: Pick<ThreadGroup, "icon" | "color">;
  className?: string;
}) {
  return (
    <GroupGlyph icon={group.icon} color={group.color} className={className} />
  );
}
