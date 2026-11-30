// Minimal typings for the parts of xmpp.js (https://github.com/xmppjs/xmpp.js) we use; the
// packages ship plain JavaScript.

declare module '@xmpp/xml' {
  import { EventEmitter } from 'node:events';

  export type Attrs = Record<string, string | number | undefined>;
  export type Child = Element | string;

  export class Element {
    constructor(name: string, attrs?: Attrs);
    name: string;
    attrs: Record<string, string | undefined>;
    children: Child[];
    parent: Element | null;
    is(name: string, xmlns?: string): boolean;
    getName(): string;
    getNS(): string | undefined;
    attr(name: string): string | undefined;
    getChild(name: string, xmlns?: string): Element | undefined;
    getChildren(name: string, xmlns?: string): Element[];
    getChildElements(): Element[];
    getChildText(name: string, xmlns?: string): string | null;
    getText(): string;
    text(): string;
    append(...children: Child[]): this;
    c(name: string, attrs?: Attrs): Element;
    t(text: string): this;
    up(): Element;
    root(): Element;
    clone(): Element;
    toString(): string;
  }

  export class Parser extends EventEmitter {
    /** The stream element (stanzas are not appended to it, but whitespace between them is). */
    root: Element | null;
    write(data: string): void;
    end(data?: string): void;
  }

  export function xml(
    name: string,
    attrs?: Attrs | null,
    ...children: (Child | null | undefined | false)[]
  ): Element;
  export function escapeXML(s: string): string;
  export default xml;
}

declare module '@xmpp/jid' {
  export class JID {
    constructor(local: string | null | undefined, domain: string, resource?: string | null);
    local: string;
    domain: string;
    resource: string;
    bare(): JID;
    equals(other: JID): boolean;
    toString(): string;
  }
  export function jid(address: string): JID;
  export function jid(local: string | null | undefined, domain: string, resource?: string | null): JID;
  export default jid;
}

declare module '@xmpp/client' {
  import type { EventEmitter } from 'node:events';
  import type { Element } from '@xmpp/xml';
  import type { JID } from '@xmpp/jid';

  export { xml } from '@xmpp/xml';

  export interface ClientOptions {
    service: string;
    domain?: string;
    username?: string;
    password?: string;
    resource?: string;
  }

  export interface Client extends EventEmitter {
    jid: JID | null;
    status: string;
    start(): Promise<JID>;
    stop(): Promise<void>;
    send(...elements: Element[]): Promise<void>;
    reconnect: { stop(): void };
    iqCaller: {
      request(stanza: Element, timeout?: number): Promise<Element>;
      get(element: Element, to?: string, timeout?: number): Promise<Element>;
      set(element: Element, to?: string, timeout?: number): Promise<Element>;
    };
  }

  export function client(options: ClientOptions): Client;
}
