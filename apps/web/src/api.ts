import { io } from "socket.io-client";

export const API_URL = import.meta.env.VITE_API_URL ?? "http://localhost:4000";

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, {
    ...options,
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(options.headers ?? {})
    }
  });

  if (response.status === 204) return undefined as T;

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.error?.message ?? "Request failed.");
  }

  return data;
}

export const socket = io(API_URL, {
  autoConnect: false,
  withCredentials: true,
  transports: ["websocket", "polling"]
});
