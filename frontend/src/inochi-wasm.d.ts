declare module 'inochi-wasm' {
  export class Puppet {
    free(): void;
    constructor(gl: WebGL2RenderingContext, file: Uint8Array);
    set(name: string, x: number, y: number): void;
    draw(dt: number, width: number, height: number, scale: number, x: number, y: number): void;
  }
  export default function init(options: { module_or_path: string | URL }): Promise<unknown>;
}

declare module 'inochi-wasm/inochi_bg.wasm?url' {
  const url: string;
  export default url;
}
