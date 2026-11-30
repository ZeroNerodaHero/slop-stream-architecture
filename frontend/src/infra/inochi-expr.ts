export interface ExprScope {
  blend(name: string): number;
  bone(name: string, what: 'x' | 'y' | 'z' | 'roll' | 'pitch' | 'yaw'): number;
  time(): number;
}

export type Expr = (scope: ExprScope) => number;

type Token = { kind: 'num'; value: number } | { kind: 'str'; value: string } | { kind: 'name'; value: string } | { kind: 'op'; value: string };

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const hermite = (x: number, tx: number, y: number, ty: number, t: number) => {
  const t2 = t * t;
  const t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * x + (t3 - 2 * t2 + t) * tx + (-2 * t3 + 3 * t2) * y + (t3 - t2) * ty;
};

const MATHS: Record<string, (...args: number[]) => number> = {
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  sinh: Math.sinh,
  cosh: Math.cosh,
  tanh: Math.tanh,
  psin: (v) => clamp(Math.sin(v), 0, 1),
  pcos: (v) => clamp(Math.cos(v), 0, 1),
  ptan: (v) => clamp(Math.tan(v), 0, 1),
  usin: (v) => (1 + Math.sin(v)) / 2,
  ucos: (v) => (1 + Math.cos(v)) / 2,
  utan: (v) => (1 + Math.tan(v)) / 2,
  abs: Math.abs,
  sqrt: Math.sqrt,
  floor: Math.floor,
  ceil: Math.ceil,
  round: Math.round,
  min: Math.min,
  max: Math.max,
  clamp,
  lerp: (a, b, t) => a + (b - a) * t,
  cubic: hermite,
  degrees: (v) => (v * 180) / Math.PI,
  radians: (v) => (v * Math.PI) / 180,
  sign: Math.sign
};
const ARITY: Record<string, number> = { min: 2, max: 2, clamp: 3, lerp: 3, cubic: 5 };
const BONES: Record<string, 'x' | 'y' | 'z' | 'roll' | 'pitch' | 'yaw'> = { BONE_X: 'x', BONE_Y: 'y', BONE_Z: 'z', ROLL: 'roll', PITCH: 'pitch', YAW: 'yaw' };

function tokens(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      i++;
    } else if (/[0-9.]/.test(c)) {
      const m = /^(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/.exec(text.slice(i));
      if (!m) throw new Error(`a number that is not one at ${i}`);
      out.push({ kind: 'num', value: Number(m[0]) });
      i += m[0].length;
    } else if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i))!;
      out.push({ kind: 'name', value: m[0] });
      i += m[0].length;
    } else if (c === '"' || c === "'") {
      const end = text.indexOf(c, i + 1);
      if (end < 0) throw new Error('a string with no end');
      out.push({ kind: 'str', value: text.slice(i + 1, end) });
      i = end + 1;
    } else if ('+-*/%^(),'.includes(c)) {
      out.push({ kind: 'op', value: c });
      i++;
    } else {
      throw new Error(`"${c}" is not read here`);
    }
  }
  return out;
}

export function compileExpr(text: string): Expr {
  const list = tokens(text.trim().replace(/^return\s+/, ''));
  let at = 0;
  const peek = () => list[at];
  const isOp = (value: string) => {
    const t = peek();
    return t?.kind === 'op' && t.value === value;
  };
  const take = (value: string) => {
    if (!isOp(value)) throw new Error(`"${value}" was wanted`);
    at++;
  };

  const sum = (): Expr => {
    let left = product();
    while (isOp('+') || isOp('-')) {
      const op = (list[at++] as { value: string }).value;
      const a = left;
      const b = product();
      left = op === '+' ? (s) => a(s) + b(s) : (s) => a(s) - b(s);
    }
    return left;
  };
  const product = (): Expr => {
    let left = unary();
    while (isOp('*') || isOp('/') || isOp('%')) {
      const op = (list[at++] as { value: string }).value;
      const a = left;
      const b = unary();
      left = op === '*' ? (s) => a(s) * b(s) : op === '/' ? (s) => a(s) / b(s) : (s) => a(s) - Math.floor(a(s) / b(s)) * b(s);
    }
    return left;
  };
  const unary = (): Expr => {
    if (isOp('-')) {
      at++;
      const a = unary();
      return (s) => -a(s);
    }
    if (isOp('+')) {
      at++;
      return unary();
    }
    return power();
  };
  const power = (): Expr => {
    const base = atom();
    if (!isOp('^')) return base;
    at++;
    const exponent = unary();
    return (s) => base(s) ** exponent(s);
  };
  const args = (): (Expr | string)[] => {
    take('(');
    const out: (Expr | string)[] = [];
    if (isOp(')')) {
      at++;
      return out;
    }
    for (;;) {
      const t = peek();
      if (t?.kind === 'str') {
        at++;
        out.push(t.value);
      } else {
        out.push(sum());
      }
      if (isOp(',')) {
        at++;
        continue;
      }
      take(')');
      return out;
    }
  };
  const atom = (): Expr => {
    const t = list[at++];
    if (!t) throw new Error('it ends too soon');
    if (t.kind === 'num') return () => t.value;
    if (t.kind === 'op' && t.value === '(') {
      const inner = sum();
      take(')');
      return inner;
    }
    if (t.kind !== 'name') throw new Error(`"${t.value}" is out of place`);
    const name = t.value;
    if (name === 'pi' || name === 'math_pi') return () => Math.PI;
    const given = args();
    if (name === 'BLEND' || name in BONES) {
      const key = given[0];
      if (given.length !== 1 || typeof key !== 'string') throw new Error(`${name} takes one name`);
      if (name === 'BLEND') return (s) => s.blend(key);
      const what = BONES[name]!;
      return (s) => s.bone(key, what);
    }
    if (name === 'time') {
      if (given.length) throw new Error('time takes nothing');
      return (s) => s.time();
    }
    const fn = MATHS[name];
    if (!fn) throw new Error(`${name} is not read here`);
    if (given.length !== (ARITY[name] ?? 1) || given.some((g) => typeof g === 'string')) throw new Error(`${name} takes ${ARITY[name] ?? 1}`);
    const parts = given as Expr[];
    return (s) => fn(...parts.map((part) => part(s)));
  };

  const whole = sum();
  if (at !== list.length) throw new Error('there is more after the end');
  return whole;
}
