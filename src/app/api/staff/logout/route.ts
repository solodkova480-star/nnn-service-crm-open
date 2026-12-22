import { STAFF_COOKIE_NAME } from "@/lib/staff-auth";
import { NextResponse } from "next/server";

export async function POST() {
  const response = NextResponse.json({ status: "signed_out" });
  response.cookies.set(STAFF_COOKIE_NAME, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: 0,
  });
  return response;
}
