import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { McpConnectCard } from './ToolDetail';

vi.mock('../Toast', () => ({ useToast: () => vi.fn() }));

it('shows client-specific copy templates without a saved key', () => {
  const { container } = render(<McpConnectCard info={{
    service: 'web-search', name: 'search', version: '1', timeout_seconds: 30,
    base_url: 'https://gateway.example',
    mcp: {
      server_name: 'search', url: 'https://gateway.example/mcp/web-search',
      tools: ['web_search'], bridge_url: '',
    },
  }} />);
  const snippet = () => container.querySelector('pre')?.textContent;
  expect(snippet()).toContain('[mcp_servers."search"]');
  expect(snippet()).toContain('Bearer <AIGX API Key>');
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'claude' } });
  expect(snippet()).toContain('"type": "http"');
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'gemini' } });
  expect(snippet()).toContain('"httpUrl"');
  expect(snippet()).toContain('/mcp/web-search');
});
