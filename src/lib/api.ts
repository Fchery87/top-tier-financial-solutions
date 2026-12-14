const getApiBase = () => {
  if (typeof window === 'undefined') {
    const baseUrl =
      process.env.NEXT_PUBLIC_APP_URL ||
      process.env.APP_URL ||
      (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://127.0.0.1:3000');
    return `${baseUrl}/api`;
  }
  return '/api';
};

export interface ContactFormData {
  full_name: string;
  email: string;
  phone_number?: string;
  message?: string;
}

export interface ContactFormResponse {
  id: string;
  message: string;
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'ApiError';
  }
}

async function handleResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const error = await response
      .json()
      .catch(() => ({ detail: 'Request failed' })) as { detail?: string; error?: string; message?: string };
    throw new ApiError(response.status, error.detail || error.error || error.message || 'Request failed');
  }
  return response.json();
}

export async function submitContactForm(data: ContactFormData): Promise<ContactFormResponse> {
  const response = await fetch(`${getApiBase()}/public/contact-forms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  return handleResponse<ContactFormResponse>(response);
}
