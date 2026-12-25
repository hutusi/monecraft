import { AppIcon } from "@/lib/ui/appIcon";

/**
 * The picture shown when a link to the site is shared: the name in block
 * letters over a strip of grass blocks. Drawn from divs like the app icon
 * (Satori has no canvas), including the letters — Satori can't read the woff2
 * the UI font ships as.
 */

/** 5×7 glyphs, one string per row. */
const GLYPHS: Record<string, readonly string[]> = {
  M: ["#...#", "##.##", "#.#.#", "#...#", "#...#", "#...#", "#...#"],
  O: [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  N: ["#...#", "##..#", "#.#.#", "#..##", "#...#", "#...#", "#...#"],
  E: ["#####", "#....", "#....", "####.", "#....", "#....", "#####"],
  C: [".####", "#....", "#....", "#....", "#....", "#....", ".####"],
  R: ["####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"],
  A: [".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  F: ["#####", "#....", "#....", "####.", "#....", "#....", "#...."],
  T: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."]
};

const TITLE = "MONECRAFT";
const range = (length: number) => Array.from({ length }, (_, i) => i);
const PIXEL = 18;
const BLOCK = 150;

function BlockLetters({ color, offset }: { color: string; offset: number }) {
  return (
    <div
      style={{ position: "absolute", top: 170 + offset, left: 0, width: "100%", display: "flex", justifyContent: "center", gap: PIXEL, paddingLeft: offset }}
    >
      {range(TITLE.length).map((i) => (
        <div key={i} style={{ display: "flex", flexDirection: "column" }}>
          {range(7).map((y) => (
            <div key={y} style={{ display: "flex" }}>
              {range(5).map((x) => (
                <div key={x} style={{ width: PIXEL, height: PIXEL, backgroundColor: GLYPHS[TITLE[i]][y][x] === "#" ? color : "transparent" }} />
              ))}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

export function SocialCard() {
  return (
    <div
      style={{
        position: "relative",
        width: "100%",
        height: "100%",
        display: "flex",
        alignItems: "flex-end",
        background: "linear-gradient(180deg, #5084c8 0%, #87bfff 70%)"
      }}
    >
      <BlockLetters color="rgba(0, 0, 0, 0.45)" offset={8} />
      <BlockLetters color="#fcfcfc" offset={0} />
      {range(1200 / BLOCK).map((i) => (
        <div key={i} style={{ width: BLOCK, height: BLOCK, display: "flex" }}>
          <AppIcon />
        </div>
      ))}
    </div>
  );
}
