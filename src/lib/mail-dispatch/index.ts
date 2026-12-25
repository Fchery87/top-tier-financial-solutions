import { renderPackets } from './pdf';

export type Enclosure = { id: string; fileName: string; bytes: Uint8Array };
export type Packet = { id: string; sender: string; recipient: string; letter: string; files: Enclosure[] };
export type Issue = { dispute_id: string; code: string; document_id?: string; filename?: string; missing?: string; message?: string };

export interface MailDispatchConnector {
  id: string;
  dispatch(packets: Packet[], draft: boolean): Promise<{ bytes: Uint8Array } | { issues: Issue[] }>;
}

const connectors = new Map<string, MailDispatchConnector>([
  ['manual_pdf', { id: 'manual_pdf', dispatch: renderPackets }],
]);

export function resolveConnector(id = 'manual_pdf') {
  return connectors.get(id) ?? { code: 'CONNECTOR_NOT_CONFIGURED' as const };
}
