import type { TourPerson } from "@/lib/fork-sdk";
import type { Lang } from "@/lib/steps";

const DEMO_PEOPLE: ReadonlyArray<{ id: string; name: Record<Lang, string> }> = [
  { id: "x-masha", name: { ru: "Маша", en: "Masha" } },
  { id: "x-misha", name: { ru: "Миша", en: "Mike" } },
  { id: "x-anna", name: { ru: "Анна", en: "Anna" } },
];

export interface DemoCast {
  you: TourPerson;
  friends: readonly TourPerson[];
}

export function demoCast(lang: Lang, me: TourPerson | null): DemoCast {
  const you: TourPerson = me ?? { id: "x-you", displayName: lang === "ru" ? "Вы" : "You", avatarUrl: null, isOwner: false };
  const friends = DEMO_PEOPLE.map(({ id, name }) => ({ id, displayName: name[lang], avatarUrl: null, isOwner: false }));
  return { you, friends };
}
