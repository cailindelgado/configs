/**
 * Vim editor for pi.
 *
 * Modes: `escape` leaves insert or replace for normal, and in normal it stays
 * pi's own escape (abort the turn, close a menu). `i` `a` `I` `A` `o` `O` `s`
 * `S` enter insert, `R` enters replace (typing overwrites the character under
 * the caret).
 *
 * A wrapped line counts as a line: `j`/`k` move by display line (the editor's
 * own cursor-up/down, which steps through the wrap), and `0` `^` `$` stop at
 * the display line's edges. `w`/`b` move by word, counts work (`3j`, `2dd`).
 *
 * `y` and `d` take a motion (`yy` `dd` `yw` `db` `y$` ...), `x` `X` `D` `C`
 * `s` `S` do the usual. Every yank and delete is written to the system
 * clipboard with pi's own `copyToClipboard`, so `yy` here pastes in a browser;
 * `p` and `P` paste the register back (line-wise yanks paste as whole lines).
 *
 * Known gaps: no visual mode, no `gg`/`G`/`f`/`t`, no `r`, no text objects,
 * and `.` doesn't repeat. `u` is the editor's own undo (ctrl+-).
 */

import { CustomEditor, copyToClipboard, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** Sequences the editor already understands; vim keys are translated to these. */
const KEY = {
	left: "\x1b[D",
	right: "\x1b[C",
	up: "\x1b[A",
	down: "\x1b[B",
	wordLeft: "\x1bb",
	wordRight: "\x1bf",
	lineStart: "\x1b[H",
	lineEnd: "\x1b[F",
	deleteToEnd: "\x0b",
	del: "\x1b[3~",
	backspace: "\x7f",
	newline: "\n",
	undo: "\x1f",
} as const;

const MOTIONS = "hljkbw0$^" as const;

type Mode = "normal" | "insert" | "replace";
type Operator = "" | "g" | "d" | "y" | "c";

interface Chunk {
	startIndex: number;
	endIndex: number;
}

type WrapLine = (line: string, maxWidth: number) => Chunk[];

/**
 * The editor's own word wrapper, so `0` and `$` land where the text really
 * wraps. It isn't on pi-tui's public export list, so a failure here only costs
 * the wrap-aware `0`/`$` (they fall back to the logical line).
 */
let wrapLine: WrapLine | null = null;
try {
	const editor = (await import("@earendil-works/pi-tui/dist/components/editor.js")) as { wordWrapLine?: WrapLine };
	wrapLine = editor.wordWrapLine ?? null;
} catch {
	wrapLine = null;
}

export class VimEditor extends CustomEditor {
	private mode: Mode = "insert";
	/** A key waiting for its motion: `d` in `dd`, `y` in `yy`, `g` in `gg`. */
	private operator: Operator = "";
	private count = "";
	private register = "";
	/** Whether the register came from a whole-line yank or delete. */
	private linewise = false;
	/** Last render's width, so wrapping can be worked out between renders. */
	private width = 80;

	constructor(...args: ConstructorParameters<typeof CustomEditor>) {
		super(...args);
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape")) {
			if (this.mode !== "normal") {
				this.enter("normal");
				return;
			}
			this.dropPending();
			super.handleInput(data);
			return;
		}
		if (this.mode === "insert") {
			super.handleInput(data);
			return;
		}
		if (this.mode === "replace") {
			this.replaceInput(data);
			return;
		}
		this.normalInput(data);
	}

	render(width: number): string[] {
		this.width = width;
		const lines = super.render(width);
		const label = this.mode === "normal" ? " NORMAL " : this.mode === "replace" ? " REPLACE " : " INSERT ";
		const last = lines.length - 1;
		if (last >= 0 && visibleWidth(lines[last] ?? "") >= label.length) {
			lines[last] = truncateToWidth(lines[last] ?? "", Math.max(0, width - label.length), "") + label;
		}
		return lines;
	}

	// ---- modes -----------------------------------------------------------

	private enter(mode: Mode): void {
		this.mode = mode;
		this.dropPending();
		this.tui.requestRender();
	}

	private replaceInput(data: string): void {
		if (matchesKey(data, "backspace")) {
			super.handleInput(KEY.backspace);
			return;
		}
		// A printable character overwrites what is under the caret.
		if (data.length === 1 && data.charCodeAt(0) >= 32) {
			if (this.getCursor().col < this.currentLine().length) super.handleInput(KEY.del);
			super.handleInput(data);
			return;
		}
		super.handleInput(data);
	}

	private normalInput(data: string): void {
		// A paste or a mouse report is the editor's business, not a motion's.
		if (data.length > 1) {
			if (data.includes("\x1b[200~")) {
				this.enter("insert");
				super.handleInput(data);
			}
			return;
		}
		// Counts: `3j`, `2dd`, and `10` where the 0 trails a count.
		if (!this.operator && data >= "1" && data <= "9") {
			this.count += data;
			return;
		}
		if (!this.operator && data === "0" && this.count) {
			this.count += data;
			return;
		}
		const typed = this.count;
		const count = typed === "" ? 1 : Math.max(1, Number(typed));
		const operator = this.operator;
		this.operator = "";
		this.count = "";

		if (operator === "g") {
			if (data === "g") this.toLine(0, 0);
			return;
		}
		if (operator === "y") {
			if (data === "y") this.yankLines(count);
			else if (isMotion(data)) this.yankMotion(data, count);
			return;
		}
		if (operator === "d") {
			if (data === "d") this.deleteLines(count);
			else if (isMotion(data)) this.deleteMotion(data, count, false);
			return;
		}
		if (operator === "c") {
			if (data === "c") this.changeLines(count);
			else if (isMotion(data)) this.deleteMotion(data, count, true);
			return;
		}

		if (isMotion(data)) {
			this.move(data, count);
			return;
		}
		switch (data) {
			case "i":
				this.enter("insert");
				return;
			case "a":
				super.handleInput(KEY.right);
				this.enter("insert");
				return;
			case "I":
				this.toVisualStart();
				this.enter("insert");
				return;
			case "A":
				this.toVisualEnd();
				this.enter("insert");
				return;
			case "o":
				super.handleInput(KEY.lineEnd);
				super.handleInput(KEY.newline);
				this.enter("insert");
				return;
			case "O":
				super.handleInput(KEY.lineStart);
				super.handleInput(KEY.newline);
				this.enter("insert");
				return;
			case "R":
				this.enter("replace");
				return;
			case "x":
				this.deleteChars(count);
				return;
			case "X":
				for (let i = 0; i < count; i++) super.handleInput(KEY.backspace);
				return;
			case "D":
				this.deleteToLineEnd(false);
				return;
			case "C":
				this.deleteToLineEnd(true);
				return;
			case "s":
				this.deleteChars(count);
				this.enter("insert");
				return;
			case "S":
				this.changeLines(count);
				return;
			case "p":
				this.paste(true);
				return;
			case "P":
				this.paste(false);
				return;
			case "u":
				super.handleInput(KEY.undo);
				return;
			case "d":
			case "y":
			case "c":
			case "g":
				// The operator keeps the count it was typed with, so `2dd` knows it.
				this.operator = data;
				this.count = typed;
				return;
			default:
				// Enter still submits; anything else unmapped is swallowed, so
				// normal mode never types into the message.
				if (matchesKey(data, "enter")) super.handleInput(data);
				return;
		}
	}

	private dropPending(): void {
		this.operator = "";
		this.count = "";
	}

	// ---- the buffer ------------------------------------------------------

	private currentLine(): string {
		return this.getLines()[this.getCursor().line] ?? "";
	}

	private flatText(): string {
		return this.getLines().join("\n");
	}

	private flatIndex(): number {
		const { line, col } = this.getCursor();
		const lines = this.getLines();
		let index = col;
		for (let i = 0; i < line && i < lines.length; i++) index += (lines[i] ?? "").length + 1;
		return index;
	}

	private positionAt(flat: number): { line: number; col: number } {
		const lines = this.getLines();
		let rest = Math.max(0, flat);
		for (let i = 0; i < lines.length; i++) {
			const length = (lines[i] ?? "").length;
			if (rest <= length) return { line: i, col: rest };
			rest -= length + 1;
		}
		const last = Math.max(0, lines.length - 1);
		return { line: last, col: (lines[last] ?? "").length };
	}

	/** Puts the caret on a logical line at a column, through the editor's own keys. */
	private toLine(line: number, col: number): void {
		const target = Math.max(0, Math.min(line, this.getLines().length - 1));
		for (let guard = 0; guard < 5000; guard++) {
			const now = this.getCursor();
			if (now.line === target) break;
			const before = now.line * 100000 + now.col;
			super.handleInput(now.line > target ? KEY.up : KEY.down);
			const after = this.getCursor();
			if (after.line * 100000 + after.col === before) break; // can't move any further
		}
		super.handleInput(KEY.lineStart);
		const length = this.currentLine().length;
		this.repeat(KEY.right, Math.max(0, Math.min(col, length)));
	}

	private repeat(sequence: string, times: number): void {
		for (let i = 0; i < times; i++) super.handleInput(sequence);
	}

	// ---- wrapping --------------------------------------------------------

	/** The width the editor wraps at, worked out the way its render does. */
	private layoutWidth(): number {
		const maxPadding = Math.max(0, Math.floor((this.width - 1) / 2));
		const paddingX = Math.min(this.getPaddingX(), maxPadding);
		const contentWidth = Math.max(1, this.width - paddingX * 2);
		return Math.max(1, contentWidth - (paddingX ? 0 : 1));
	}

	private chunks(lineIndex: number): Chunk[] {
		const text = this.getLines()[lineIndex] ?? "";
		if (wrapLine) return wrapLine(text, this.layoutWidth());
		return [{ startIndex: 0, endIndex: text.length }];
	}

	private chunkAt(lineIndex: number, col: number): Chunk {
		const chunks = this.chunks(lineIndex);
		const last = chunks[chunks.length - 1] ?? { startIndex: 0, endIndex: 0 };
		for (const chunk of chunks) {
			if (col >= chunk.startIndex && col < chunk.endIndex) return chunk;
		}
		return col <= 0 ? (chunks[0] ?? last) : last;
	}

	private toVisualStart(): void {
		const { line, col } = this.getCursor();
		this.toLine(line, this.chunkAt(line, col).startIndex);
	}

	private toVisualEnd(): void {
		const { line, col } = this.getCursor();
		this.toLine(line, this.chunkAt(line, col).endIndex);
	}

	// ---- motions ---------------------------------------------------------

	private move(motion: string, count: number): void {
		const sequence =
			motion === "h"
				? KEY.left
				: motion === "l"
					? KEY.right
					: motion === "j"
						? KEY.down
						: motion === "k"
							? KEY.up
							: motion === "w"
								? KEY.wordRight
								: motion === "b"
									? KEY.wordLeft
									: null;
		if (sequence) {
			if (motion === "w") {
				for (let i = 0; i < count; i++) this.wordForward();
			} else {
				this.repeat(sequence, count);
			}
			return;
		}
		if (motion === "$") this.toVisualEnd();
		else this.toVisualStart(); // 0 and ^
	}

	/** Where a motion ends, with the caret put back where it started. */
	private range(motion: string, count: number): [number, number] | null {
		const start = this.getCursor();
		const from = this.flatIndex();
		this.move(motion, count);
		const to = this.flatIndex();
		this.toLine(start.line, start.col);
		return from <= to ? [from, to] : [to, from];
	}

	/** Vim's `w`: end of this word, then past the blanks to the next word's start. */
	private wordForward(): void {
		super.handleInput(KEY.wordRight);
		for (let guard = 0; guard < 500; guard++) {
			const line = this.currentLine();
			const character = line[this.getCursor().col];
			if (character === undefined || !/\s/.test(character)) return;
			super.handleInput(KEY.right);
		}
	}

	// ---- registers -------------------------------------------------------

	private setRegister(text: string, linewise = false): void {
		if (text === "") return;
		this.register = text;
		this.linewise = linewise;
		void copyToClipboard(text).catch(() => {});
	}

	private yankMotion(motion: string, count: number): void {
		const bounds = this.range(motion, count);
		if (bounds) this.setRegister(this.flatText().slice(bounds[0], bounds[1]));
	}

	private deleteMotion(motion: string, count: number, thenInsert: boolean): void {
		const bounds = this.range(motion, count);
		if (bounds) {
			this.setRegister(this.flatText().slice(bounds[0], bounds[1]));
			this.deleteRange(bounds[0], bounds[1]);
		}
		if (thenInsert) this.enter("insert");
	}

	/** Removes a flat range, letting delete eat the newlines it crosses. */
	private deleteRange(from: number, to: number): void {
		const start = this.positionAt(from);
		this.toLine(start.line, start.col);
		this.repeat(KEY.del, Math.max(0, to - from));
	}

	private deleteChars(count: number): void {
		const from = this.flatIndex();
		this.setRegister(this.flatText().slice(from, from + count));
		this.repeat(KEY.del, count);
	}

	private deleteToLineEnd(thenInsert: boolean): void {
		const { col } = this.getCursor();
		const line = this.currentLine();
		this.setRegister(line.slice(col));
		this.repeat(KEY.del, Math.max(0, line.length - col));
		if (thenInsert) this.enter("insert");
	}

	// ---- line operations -------------------------------------------------

	private yankLines(count: number): void {
		const start = this.getCursor().line;
		const taken = Math.min(count, this.getLines().length - start);
		if (taken <= 0) return;
		this.setRegister(this.lineTextAt(start, taken), true);
	}

	/** Lines joined as they read in the buffer, with the newline that ends them. */
	private lineTextAt(start: number, count: number): string {
		const lines = this.getLines();
		const taken = lines.slice(start, start + count).join("\n");
		return start + count < lines.length ? `${taken}\n` : taken;
	}

	/** Deletes whole lines through the editor's own keys, so undo still works. */
	private removeLines(at: number, count: number): void {
		this.toLine(at, 0);
		for (let i = 0; i < count; i++) {
			super.handleInput(KEY.lineStart);
			this.repeat(KEY.del, this.currentLine().length);
			super.handleInput(KEY.del); // pulls the next line up
		}
	}

	private deleteLines(count: number): void {
		const start = this.getCursor().line;
		const taken = Math.min(count, this.getLines().length - start);
		if (taken <= 0) return;
		this.setRegister(this.lineTextAt(start, taken), true);
		this.removeLines(start, taken);
	}

	/** `cc`/`S`: the line's text goes, the line itself stays, and insert mode opens on it. */
	private changeLines(count: number): void {
		const start = this.getCursor().line;
		const taken = Math.max(1, Math.min(count, this.getLines().length - start));
		this.setRegister(this.lineTextAt(start, taken), true);
		if (taken > 1) this.removeLines(start + 1, taken - 1);
		this.toLine(start, 0);
		super.handleInput(KEY.lineStart);
		this.repeat(KEY.del, this.currentLine().length);
		this.enter("insert");
	}

	private paste(after: boolean): void {
		if (!this.register) return;
		const linewise = this.linewise;
		if (!linewise) {
			if (after) super.handleInput(KEY.right);
			this.insertTextAtCursor(this.register);
			return;
		}
		const text = this.register.replace(/\n$/, "");
		const { line } = this.getCursor();
		const lastLine = this.getLines().length - 1;
		const target = after ? Math.min(line + 1, lastLine) : line;
		if (after && line === lastLine) {
			// Nothing below to paste onto: open a line at the end.
			super.handleInput(KEY.lineEnd);
			super.handleInput(KEY.newline);
			this.insertTextAtCursor(text);
			return;
		}
		this.toLine(target, 0);
		this.insertTextAtCursor(`${text}\n`);
	}
}

function isMotion(data: string): data is (typeof MOTIONS)[number] {
	return (MOTIONS as string).includes(data) && data.length === 1;
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		ctx.ui.setEditorComponent((tui, theme, keybindings) => new VimEditor(tui, theme, keybindings));
	});
}
