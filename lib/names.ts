export const TRAVEL_NAMES = [
  'Dubu',
  'Mochi',
  'Nari',
  'Pico',
  'Lulu',
  'Coco',
  'Taro',
  'Milo',
] as const;

export function pickTravelNames(
  nextInt: (max: number) => number = (max: number) =>
    Math.floor(Math.random() * max),
): [string, string] {
  const first = nextInt(TRAVEL_NAMES.length);
  const second =
    (first + 1 + nextInt(TRAVEL_NAMES.length - 1)) % TRAVEL_NAMES.length;
  return [TRAVEL_NAMES[first], TRAVEL_NAMES[second]];
}
