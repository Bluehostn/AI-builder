import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.53.0";

const openAIApiKey = Deno.env.get("OPENAI_API_KEY");
const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// The service-role client is server-only. Never accept a user ID from the browser.
const adminClient = createClient(supabaseUrl, supabaseServiceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

const json = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: corsHeaders });

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const authorization = req.headers.get("Authorization") ?? "";
    const match = authorization.match(/^Bearer\s+(.+)$/i);
    if (!match) return json({ error: "Authentication required" }, 401);

    // Validate the bearer token with Supabase Auth; do not trust body.userId.
    const authClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: `Bearer ${match[1]}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: authData, error: authError } = await authClient.auth.getUser(match[1]);
    if (authError || !authData.user) return json({ error: "Invalid or expired session" }, 401);
    const userId = authData.user.id;

    const body = await req.json();
    const message = typeof body.message === "string" ? body.message.trim() : "";
    const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";

    if (!message || message.length > 8000) {
      return json({ error: "Message is required and must be 8,000 characters or fewer" }, 400);
    }
    if (!sessionId || sessionId.length > 128) {
      return json({ error: "A valid session ID is required" }, 400);
    }
    if (!openAIApiKey) return json({ error: "AI service is not configured" }, 503);

    // Save only under the authenticated account and retain the exact row ID.
    const { data: savedMessage, error: insertError } = await adminClient
      .from("chatbot_messages")
      .insert({
        user_message: message,
        session_id: sessionId,
        user_id: userId,
        bot_response: "",
      })
      .select("id")
      .single();

    if (insertError || !savedMessage) {
      console.error("Unable to save chat message:", insertError?.message ?? "No row returned");
      return json({ error: "Unable to save this message" }, 500);
    }

    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${openAIApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4.1-2025-04-14",
        messages: [
          {
            role: "system",
            content: `أنت مساعد ذكي متخصص في إنشاء المواقع والتطبيقات. تساعد المستخدمين في:
- تطوير مواقع الويب باستخدام React, Vue, Angular
- إنشاء تطبيقات الموبايل
- تصميم APIs وقواعد البيانات
- إعطاء نصائح للبرمجة وأفضل الممارسات
- مساعدة في تصدير ونشر المشاريع

أجب باللغة العربية بشكل واضح ومفيد. قدم حلول عملية وأمثلة كود عند الحاجة.`,
          },
          { role: "user", content: message },
        ],
        max_tokens: 1000,
        temperature: 0.7,
      }),
    });

    if (!response.ok) {
      console.error("OpenAI request failed with status:", response.status);
      return json({ error: "The AI provider could not process this request" }, 502);
    }

    const data = await response.json();
    const botResponse = data?.choices?.[0]?.message?.content;
    if (typeof botResponse !== "string" || !botResponse.trim()) {
      console.error("OpenAI returned an empty or invalid response");
      return json({ error: "The AI provider returned an invalid response" }, 502);
    }

    const { error: updateError } = await adminClient
      .from("chatbot_messages")
      .update({ bot_response: botResponse })
      .eq("id", savedMessage.id)
      .eq("user_id", userId);

    if (updateError) {
      console.error("Unable to save AI response:", updateError.message);
      return json({ error: "The response was generated but could not be saved" }, 500);
    }

    return json({ response: botResponse, sessionId });
  } catch (error) {
    // Never log chat text, prompts, provider response bodies, or access tokens.
    console.error("AI chat request failed:", error instanceof Error ? error.message : "Unknown error");
    return json({ error: "An unexpected error occurred while processing the chat" }, 500);
  }
});
