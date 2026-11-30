import { createChatPostHandler } from "@/lib/chat";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = createChatPostHandler();
