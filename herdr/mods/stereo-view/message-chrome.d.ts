export const TEXT_COPY_CONTROL: string;
export const ICON_COPY_CONTROL: string;
export const TEXT_GO_TO_CONTROL: string;
export const ICON_GO_TO_CONTROL: string;
export interface MessageChromeInput {
  width: number;
  label: string;
  showTime: boolean;
  annotation: string;
  inline: boolean;
  copy: boolean;
  goTo: boolean;
  icons: boolean;
  hasBody: boolean;
  standalone: boolean;
}
export interface MessageChromeLayout {
  time: string;
  clockWidth: number;
  besideClock: boolean;
  notes: string[];
  headerRows: number;
  copy: string;
  copyWidth: number;
  copyColumn: number | undefined;
  goTo: string;
  goToWidth: number;
  goToColumn: number | undefined;
}
export function messageChrome(input: MessageChromeInput, measure: (text: string) => number,
  wrap: (text: string, width: number) => string[], includeNotes?: boolean): MessageChromeLayout;
