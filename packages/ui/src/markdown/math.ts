// Math syntax for the shared Markdown (markdown.tsx): remark-math for `$$...$$` (inline or a
// block) and ```math fences, plus single-dollar `$...$` inline math under a
// stricter rule than remark-math's, so dollar amounts in prose stay text.
// remark-math's own single-dollar mode pairs any two dollars ("$19 base and
// $29 pro" would be math), so it is off and this construct takes `$` instead:
// - the opening `$` follows no letter or digit ("9.43$", "US$5") and is
//   followed by no space, digit or closing punctuation ("$19", "$0.08",
//   "+0.004/$), ... 0.000/$");
// - the closing `$` is the next `$` on the same line (`\$` inside is a
//   literal), follows a non-space and is followed by no letter or digit
//   ("$5 and $29", "$HOME/$USER").
// Otherwise the `$` is text. A formula that starts with a digit uses
// `$$...$$`. Measured against the store's docs (task 2938).
/// <reference types="micromark-extension-math" />
/// <reference types="remark-parse" />
import remarkMath from "remark-math";
import type { Code, Construct, Effects, State, TokenizeContext } from "micromark-util-types";
import type { Processor } from "unified";

const DOLLAR = 36;
const BACKSLASH = 92;
const SPACE = 32;
const TAB = -2;
const VIRTUAL_SPACE = -1;
const EOF = null;
// Line endings: -5 CR, -4 LF, -3 CRLF.
const lineEnding = (c: Code) => c !== EOF && c < -2;
const blank = (c: Code) => c === EOF || c === SPACE || c === TAB || c === VIRTUAL_SPACE || lineEnding(c);
const digit = (c: Code) => c !== EOF && c >= 48 && c <= 57;
// ) ] , . / : ; ! ?: closing punctuation, which no formula starts with.
const closing = (c: Code) => c !== EOF && ")],./:;!?".includes(String.fromCharCode(c));
// A digit, ASCII letter or `_`.
const word = (c: Code) =>
  c !== EOF && (digit(c) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95);

// After a candidate closing `$` (checked, not consumed): no word character
// follows.
const closer: Construct = {
  tokenize(effects: Effects, ok: State, nok: State): State {
    return (code) => {
      effects.enter("data");
      effects.consume(code);
      effects.exit("data");
      return (next) => (word(next) ? nok(next) : ok(next));
    };
  },
};

const singleDollar: Construct = {
  name: "mathTextSingleDollar",
  // Not right after another `$` (that is remark-math's `$$`) or a word.
  // micromark asks `previous` only to decide whether to try `$` constructs at
  // all (remark-math's says yes), so the tokenizer checks it again.
  previous: (code) => code !== DOLLAR && !word(code),
  tokenize(this: TokenizeContext, effects: Effects, ok: State, nok: State): State {
    const before = this.previous;
    let last: Code = EOF;
    const close: State = (code) => {
      effects.exit("mathTextData");
      effects.enter("mathTextSequence");
      effects.consume(code);
      effects.exit("mathTextSequence");
      effects.exit("mathText");
      return ok;
    };
    const escaped: State = (code) => {
      if (code === EOF || lineEnding(code)) return nok(code);
      effects.consume(code);
      last = code;
      return data;
    };
    const data: State = (code) => {
      if (code === EOF || lineEnding(code)) return nok(code);
      if (code === BACKSLASH) {
        effects.consume(code);
        last = code;
        return escaped;
      }
      if (code === DOLLAR) return blank(last) ? nok(code) : effects.check(closer, close, nok)(code);
      effects.consume(code);
      last = code;
      return data;
    };
    return (code) => {
      if (before === DOLLAR || word(before)) return nok(code);
      effects.enter("mathText");
      effects.enter("mathTextSequence");
      effects.consume(code);
      effects.exit("mathTextSequence");
      return (first) => {
        if (blank(first) || first === DOLLAR || digit(first) || closing(first)) return nok(first);
        effects.enter("mathTextData");
        return data(first);
      };
    };
  },
};

// The remark plugin: remark-math (no single-dollar mode) plus the construct
// above, which mdast-util-math turns into `inlineMath` like remark-math's own.
export function remarkMathSafe(this: Processor) {
  remarkMath.call(this, { singleDollarTextMath: false });
  const data = this.data();
  (data.micromarkExtensions ??= []).push({ text: { [DOLLAR]: singleDollar } });
}
