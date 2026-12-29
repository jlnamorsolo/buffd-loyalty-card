import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireUser } from "@/lib/auth-middleware";
import { addDaysISO, formatReadable, makeClientSlug, makeStudioSlug, todayISO } from "@/lib/format";
import { formatTime, isOpenDay, resolveBookingMode, slotsForDate } from "@/lib/booking";

const dateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const MAX_PAYMENT_QRS = 2;

// Studio-local times for the Google Calendar mirror (this app serves PH studios).
const STUDIO_TIME_ZONE = "Asia/Manila";

const slugInput = (data) => z.object({ slug: z.string().min(1).max(80) }).parse(data);

async function loadStudio(base44) {
  const page = await base44.entities.Studio.list({ sort: "-created_date", limit: 1 });
  return page.items?.[0] ?? null;
}

// The showcase studio: the first one created, used by the demo landing and old printed links.
async function loadDemoStudio(base44) {
  const page = await base44.entities.Studio.list({ sort: "created_date", limit: 1 });
  return page.items?.[0] ?? null;
}

async function loadStudioForClient(base44, client) {
  if (client?.studio_id) {
    const studio = await base44.entities.Studio.get(client.studio_id).catch(() => null);
    if (studio) return studio;
  }
  return loadStudio(base44);
}

async function loadStudioBySlug(base44, key) {
  const page = await base44.entities.Studio.filter({ slug: key }, { limit: 1 });
  if (page.items?.length) return page.items[0];
  return base44.entities.Studio.get(key).catch(() => null);
}

async function loadClient(base44, slug) {
  const page = await base44.entities.LoyaltyClient.filter({ slug }, { limit: 1 });
  return page.items?.[0] ?? null;
}

function normalizeEmail(value) {
  return (value || "").trim().toLowerCase();
}

function parseClosedDates(value) {
  const list = Array.isArray(value)
    ? value
    : String(value || "")
        .split(",")
        .map((item) => item.trim());
  return [...new Set(list.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
}

function isClosedDate(studio, isoDate) {
  return parseClosedDates(studio?.booking_closed_dates).includes(isoDate);
}

// A studio belongs to the owner whose signup email is also their login email. Admins see all.
function canManageStudio(user, studio) {
  if (!user || !studio) return false;
  if (user.role === "admin") return true;
  const owner = normalizeEmail(studio.owner_email);
  return Boolean(owner) && owner === normalizeEmail(user.email);
}

// The studio a signed-in user manages: the one they registered, else the showcase studio for admins.
async function loadStudioForUser(base44, user) {
  const email = normalizeEmail(user?.email);
  if (email) {
    const owned = await base44.entities.Studio.filter(
      { owner_email: email },
      { sort: "created_date", limit: 1 },
    );
    if (owned.items?.length) return owned.items[0];
  }
  return user?.role === "admin" ? loadDemoStudio(base44) : null;
}

async function makeUniqueStudioSlug(base44, name) {
  const base = makeStudioSlug(name);
  let slug = base;
  for (let attempt = 2; attempt < 50; attempt += 1) {
    const page = await base44.entities.Studio.filter({ slug }, { limit: 1 });
    if (!page.items?.length) return slug;
    slug = `${base}-${attempt}`;
  }
  return `${base}-${Date.now().toString().slice(-5)}`;
}

export const getStudio = createServerFn({ method: "GET" }).handler(async ({ context }) => {
  return loadDemoStudio(context.getBase44());
});

export const getStudioBySlug = createServerFn({ method: "GET" })
  .inputValidator((data) =>
    z.object({ studio_slug: z.string().min(1).max(80) }).parse(data ?? {}),
  )
  .handler(({ data, context }) => loadStudioBySlug(context.getBase44(), data.studio_slug));

export const getSalonState = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((data) =>
    z.object({ studio_slug: z.string().min(1).max(80) }).parse(data ?? {}),
  )
  .handler(async ({ data, context }) => {
    const base44 = context.getBase44();
    const studio = await loadStudioBySlug(base44, data.studio_slug);
    if (!studio) return { studio: null, clients: [], logs: [], bookings: [], forbidden: false };
    if (!canManageStudio(context.user, studio)) {
      return { studio: null, clients: [], logs: [], bookings: [], forbidden: true };
    }

    const [clientsPage, logsPage, bookingsPage] = await Promise.all([
      base44.entities.LoyaltyClient.filter(
        { studio_id: studio.id },
        { sort: "-created_date", limit: 200 },
      ),
      base44.entities.StampLog.filter(
        { studio_id: studio.id },
        { sort: "-created_date", limit: 40 },
      ),
      // Ownership is verified above, so the service role keeps the desk list working
      // even when the login email's letter case differs from the stored owner email.
      base44.asServiceRole.entities.Appointment.filter(
        {
          studio_id: studio.id,
          date: { $gte: todayISO() },
          status: { $in: ["pending", "confirmed"] },
        },
        { limit: 100 },
      ),
    ]);

    const bookings = (bookingsPage.items ?? []).sort((a, b) =>
      `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`),
    );

    return {
      studio,
      clients: clientsPage.items ?? [],
      logs: logsPage.items ?? [],
      bookings,
    };
  });

export const getClientPass = createServerFn({ method: "GET" })
  .inputValidator(slugInput)
  .handler(async ({ data, context }) => {
    const base44 = context.getBase44();
    const client = await loadClient(base44, data.slug);
    if (!client) return null;

    const studio = await loadStudioForClient(base44, client);
    if (!studio) return null;

    const [logsPage, bookingPage] = await Promise.all([
      base44.entities.StampLog.filter(
        { client_slug: client.slug },
        { sort: "-created_date", limit: 30 },
      ),
      base44.asServiceRole.entities.Appointment.filter(
        {
          studio_id: studio.id,
          client_slug: client.slug,
          date: { $gte: todayISO() },
          status: { $in: ["pending", "confirmed"] },
        },
        { limit: 10 },
      ),
    ]);

    const nextAppointment =
      (bookingPage.items ?? []).sort((a, b) =>
        `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`),
      )[0] ?? null;

    return { studio, client, logs: logsPage.items ?? [], nextAppointment };
  });

export const stampClient = createServerFn({ method: "POST" })
  .inputValidator((data) =>
    z.object({ slug: z.string().min(1).max(80), pin: z.string().max(8).optional() }).parse(data),
  )
  .handler(async ({ data, context }) => {
    const base44 = context.getBase44();
    const client = await loadClient(base44, data.slug);
    if (!client) return { ok: false, error: "That loyalty card could not be found." };

    const studio = await loadStudioForClient(base44, client);
    if (!studio) return { ok: false, error: "This studio is not set up yet." };

    if (data.pin !== undefined && data.pin !== studio.staff_pin) {
      return { ok: false, error: "Incorrect PIN. Please try again." };
    }

    const next = Math.min(client.stamps + 1, studio.target_stamps);
    const visitDate = todayISO();
    const updated = await base44.entities.LoyaltyClient.update(client.id, {
      stamps: next,
      lifetime_visits: (client.lifetime_visits || 0) + 1,
      last_visit: visitDate,
    });

    await base44.entities.StampLog.create({
      studio_id: studio.id,
      client_slug: client.slug,
      action:
        next >= studio.target_stamps
          ? `Stamp #${next} — reward unlocked`
          : `Stamp #${next} added`,
      visit_date: visitDate,
    });

    return { ok: true, client: updated, unlocked: next >= studio.target_stamps };
  });

export const redeemClient = createServerFn({ method: "POST" })
  .inputValidator((data) =>
    z.object({ slug: z.string().min(1).max(80), pin: z.string().max(8).optional() }).parse(data),
  )
  .handler(async ({ data, context }) => {
    const base44 = context.getBase44();
    const client = await loadClient(base44, data.slug);
    if (!client) return { ok: false, error: "That loyalty card could not be found." };

    const studio = await loadStudioForClient(base44, client);
    if (!studio) return { ok: false, error: "This studio is not set up yet." };

    if (data.pin !== undefined && data.pin !== studio.staff_pin) {
      return { ok: false, error: "Incorrect PIN. Please try again." };
    }

    const updated = await base44.entities.LoyaltyClient.update(client.id, { stamps: 0 });

    await base44.entities.StampLog.create({
      studio_id: studio.id,
      client_slug: client.slug,
      action: `Reward redeemed — ${studio.reward_title}`,
      visit_date: todayISO(),
    });

    return { ok: true, client: updated };
  });

export const deleteClient = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((data) =>
    z
      .object({
        studio_slug: z.string().min(1).max(80),
        slug: z.string().min(1).max(80),
      })
      .parse(data),
  )
  .handler(async ({ data, context }) => {
    const base44 = context.getBase44();
    const studio = await loadStudioBySlug(base44, data.studio_slug);
    if (!studio) return { ok: false, error: "This studio is not set up yet." };
    if (!canManageStudio(context.user, studio)) {
      return { ok: false, error: "Only this studio's owner can delete client cards." };
    }

    const client = await loadClient(base44, data.slug);
    if (!client || (client.studio_id && client.studio_id !== studio.id)) {
      return { ok: false, error: "That loyalty card could not be found." };
    }

    const [logsPage, appointmentsPage] = await Promise.all([
      base44.entities.StampLog.filter(
        { studio_id: studio.id, client_slug: client.slug },
        { limit: 500 },
      ),
      base44.asServiceRole.entities.Appointment.filter(
        { studio_id: studio.id, client_slug: client.slug },
        { limit: 200 },
      ),
    ]);

    await Promise.all([
      ...(logsPage.items ?? []).map((log) =>
        base44.entities.StampLog.delete(log.id).catch(() => null),
      ),
      ...(appointmentsPage.items ?? []).map((appt) =>
        base44.asServiceRole.entities.Appointment.update(appt.id, { client_slug: "" }).catch(
          () => null,
        ),
      ),
    ]);

    await base44.asServiceRole.entities.LoyaltyClient.delete(client.id);
    return { ok: true };
  });

// --- Booking -------------------------------------------------------------

export const getBookingSlots = createServerFn({ method: "GET" })
  .inputValidator((data) =>
    z.object({ studio_slug: z.string().min(1).max(80), date: dateString }).parse(data ?? {}),
  )
  .handler(async ({ data, context }) => {
    const base44 = context.getBase44();
    const studio = await loadStudioBySlug(base44, data.studio_slug);
    if (!studio) return { studio: null, slots: [] };
    if (resolveBookingMode(studio) !== "builtin") return { studio, slots: [] };
    if (isClosedDate(studio, data.date)) return { studio, slots: [] };

    const page = await base44.asServiceRole.entities.Appointment.filter(
      {
        studio_id: studio.id,
        date: data.date,
        status: { $in: ["pending", "confirmed"] },
      },
      { limit: 200 },
    );
    const taken = new Set((page.items ?? []).map((item) => item.time));

    return {
      studio,
      slots: slotsForDate(studio, data.date).map((time) => ({ time, taken: taken.has(time) })),
    };
  });

export const getBookingMonthAvailability = createServerFn({ method: "GET" })
  .inputValidator((data) =>
    z
      .object({
        studio_slug: z.string().min(1).max(80),
        month: z.string().regex(/^\d{4}-\d{2}$/),
      })
      .parse(data ?? {}),
  )
  .handler(async ({ data, context }) => {
    const base44 = context.getBase44();
    const studio = await loadStudioBySlug(base44, data.studio_slug);
    if (!studio) return { fullDates: [], closedDates: [] };

    const closedDates = parseClosedDates(studio.booking_closed_dates);
    if (resolveBookingMode(studio) !== "builtin") {
      return { fullDates: [], closedDates };
    }

    const [year, monthIndex] = data.month.split("-").map(Number);
    const startIso = `${data.month}-01`;
    const lastDay = new Date(Date.UTC(year, monthIndex, 0)).getUTCDate();
    const endIso = `${data.month}-${String(lastDay).padStart(2, "0")}`;

    const page = await base44.asServiceRole.entities.Appointment.filter(
      {
        studio_id: studio.id,
        date: { $gte: startIso, $lte: endIso },
        status: { $in: ["pending", "confirmed"] },
      },
      { limit: 500 },
    );

    const takenByDate = new Map();
    for (const appt of page.items ?? []) {
      if (!appt?.date || !appt?.time) continue;
      const set = takenByDate.get(appt.date) ?? new Set();
      set.add(appt.time);
      takenByDate.set(appt.date, set);
    }

    const closedSet = new Set(closedDates);
    const fullDates = [];
    const today = todayISO();

    for (let day = 1; day <= lastDay; day += 1) {
      const iso = `${data.month}-${String(day).padStart(2, "0")}`;
      if (closedSet.has(iso) || !isOpenDay(studio, iso)) continue;
      const slots = slotsForDate(studio, iso);
      if (slots.length === 0) {
        fullDates.push(iso);
        continue;
      }
      const taken = takenByDate.get(iso);
      const allTaken = taken && slots.every((time) => taken.has(time));
      const allPast = iso < today;
      if (allTaken || allPast) {
        fullDates.push(iso);
      }
    }

    return { fullDates, closedDates };
  });

export const createBooking = createServerFn({ method: "POST" })
  .inputValidator((data) =>
    z
      .object({
        studio_slug: z.string().min(1).max(80),
        client_slug: z.string().min(1).max(80).optional(),
        client_name: z.string().trim().min(2).max(80).optional(),
        service: z.string().trim().max(80).optional(),
        date: dateString,
        time: z.string().regex(/^\d{2}:\d{2}$/),
        phone: z.string().trim().max(30).optional(),
        email: z.string().trim().email().max(160).optional(),
        payment_proof_uri: z.string().max(2_000_000).optional(),
      })
      .parse(data),
  )
  .handler(async ({ data, context }) => {
    const base44 = context.getBase44();
    const studio = await loadStudioBySlug(base44, data.studio_slug);
    if (!studio) return { ok: false, error: "This studio is not set up yet." };
    if (resolveBookingMode(studio) !== "builtin") {
      return { ok: false, error: "This studio takes bookings elsewhere." };
    }
    if (!data.payment_proof_uri) {
      return { ok: false, error: "Upload your proof of payment to confirm the booking." };
    }
    if (data.date < todayISO()) return { ok: false, error: "That date has already passed." };
    if (!isOpenDay(studio, data.date) || isClosedDate(studio, data.date)) {
      return { ok: false, error: "The studio is closed that day — please pick another." };
    }

    const slots = slotsForDate(studio, data.date);
    if (slots.length === 0) {
      return { ok: false, error: "The studio isn't taking bookings at that time — pick another." };
    }
    if (!slots.includes(data.time)) {
      return { ok: false, error: "That time is outside the studio's booking hours." };
    }

    let bookingName = "";
    let bookingSlug = "";
    if (data.client_slug) {
      const client = await loadClient(base44, data.client_slug);
      if (!client || (client.studio_id && client.studio_id !== studio.id)) {
        return { ok: false, error: "Your loyalty card could not be found." };
      }
      bookingName = client.name;
      bookingSlug = client.slug;
    } else {
      if (!data.client_name) return { ok: false, error: "Please add your name to book." };
      bookingName = data.client_name;

      const cleanEmail = normalizeEmail(data.email);
      if (cleanEmail) {
        const existingClient = await base44.entities.LoyaltyClient.filter(
          { studio_id: studio.id, email: cleanEmail },
          { limit: 1 },
        );
        if (existingClient.items?.length) {
          bookingSlug = existingClient.items[0].slug;
        }
      }
    }

    const existing = await base44.asServiceRole.entities.Appointment.filter(
      {
        studio_id: studio.id,
        date: data.date,
        time: data.time,
        status: { $in: ["pending", "confirmed"] },
      },
      { limit: 1 },
    );
    if (existing.items?.length) {
      return { ok: false, error: "That time was just taken — please pick another." };
    }

    const appointment = await base44.entities.Appointment.create({
      studio_id: studio.id,
      owner_email: studio.owner_email || "",
      client_slug: bookingSlug,
      client_name: bookingName,
      service: data.service || "",
      date: data.date,
      time: data.time,
      email: data.email || "",
      phone: data.phone || "",
      payment_proof_uri: data.payment_proof_uri || "",
      status: "pending",
    });

    // Mirror the booking onto the studio's connected Google Calendar.
    try {
      const { accessToken } = await base44.asServiceRole.connectors.getConnection("googlecalendar");
      const [hours, mins] = data.time.split(":").map(Number);
      const endTotal = hours * 60 + mins + (Number(studio.booking_slot_minutes) || 60);
      const endTime = `${String(Math.floor(endTotal / 60) % 24).padStart(2, "0")}:${String(
        endTotal % 60
      ).padStart(2, "0")}`;

      await fetch("https://www.googleapis.com/calendar/v3/calendars/primary/events", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          summary: `${bookingName} — ${data.service || "Appointment"}`,
          description: `Booked with Buffd${data.email ? ` · ${data.email}` : ""}${
            data.phone ? ` · ${data.phone}` : ""
          }`,
          start: { dateTime: `${data.date}T${data.time}:00`, timeZone: STUDIO_TIME_ZONE },
          end: { dateTime: `${data.date}T${endTime}:00`, timeZone: STUDIO_TIME_ZONE },
        }),
      });
    } catch {
      // No calendar connected yet — the booking still stands.
    }

    // The client's confirmation — the booking stands even if the mail is refused.
    if (data.email) {
      try {
        await base44.asServiceRole.integrations.Core.SendEmail({
          to: data.email,
          template_name: "BookingConfirmed",
          category: "transactional",
          variables: {
            client_name: bookingName,
            studio_name: studio.name,
            date: formatReadable(data.date),
            time: formatTime(data.time),
            service: data.service || "Appointment",
          },
        });
      } catch {
        // Ignore — the studio still sees the booking at the desk.
      }
    }

    // Notify the studio owner without requiring a Base44 AI-generated email template.
    const ownerEmail = normalizeEmail(studio.owner_email);
    if (ownerEmail) {
      const studioKey = studio.slug || studio.id;
      const formattedDate = formatReadable(data.date);
      const formattedTime = formatTime(data.time);
      const serviceName = data.service || "Appointment";
      const confirmUrl = `https://buffd-loyalty-lab.base44.app/studio/${studioKey}?booking=${encodeURIComponent(
        appointment.id,
      )}`;
      const subject = `Confirm booking: ${bookingName} — ${formattedDate} at ${formattedTime}`;

      const escapeHtml = (value) =>
        String(value || "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;");

      const rawProof = String(data.payment_proof_uri || "").trim();
      const isHttpProof = /^https?:\/\//i.test(rawProof);
      const isSmallDataImage =
        /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(rawProof) && rawProof.length <= 150_000;
      const proofImgSrc = isHttpProof || isSmallDataImage ? escapeHtml(rawProof) : "";

      const safeStudioName = escapeHtml(studio.name);
      const safeClientName = escapeHtml(bookingName);
      const safeBookingId = escapeHtml(appointment.id);
      const safeDate = escapeHtml(formattedDate);
      const safeTime = escapeHtml(formattedTime);
      const safeService = escapeHtml(serviceName);
      const safeClientEmail = data.email ? escapeHtml(data.email) : "";
      const safeClientPhone = data.phone ? escapeHtml(data.phone) : "";
      const safeConfirmUrl = escapeHtml(confirmUrl);

      const bodyText = [
        `${bookingName} submitted a booking request for ${studio.name}.`,
        `Booking ID: ${appointment.id}`,
        `Date: ${formattedDate}`,
        `Time: ${formattedTime}`,
        `Service: ${serviceName}`,
        data.email ? `Client email: ${data.email}` : null,
        data.phone ? `Client phone: ${data.phone}` : null,
        isHttpProof ? `Payment proof: ${rawProof}` : rawProof ? "Payment proof: uploaded (view in studio)" : null,
        `Confirm booking: ${confirmUrl}`,
      ]
        .filter(Boolean)
        .join("\n");

      const paymentProofSection = proofImgSrc
        ? `
          <div style="margin: 16px 0;">
            <p style="margin: 0 0 8px; font-size: 13px; color: #6e5d56; font-weight: 600;">Proof of payment</p>
            <a href="${safeConfirmUrl}">
              <img src="${proofImgSrc}" alt="Proof of payment" style="max-width: 100%; max-height: 320px; border-radius: 8px; border: 1px solid #eadfd9; display: block;" />
            </a>
          </div>
        `
        : rawProof
          ? `
            <p style="margin: 12px 0 16px; font-size: 13px; color: #6e5d56;">
              Proof of payment was uploaded with this booking. Open <strong>Confirm booking</strong> to view it in your studio desk.
            </p>
          `
          : "";

      const bodyHtml = `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; color: #1f1a18; background: #faf7f5; border: 1px solid #eadfd9; border-radius: 12px;">
          <p style="margin: 0 0 6px; font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; color: #8c6d62;">Buffd Booking Request</p>
          <h2 style="margin: 0 0 12px; font-size: 20px; line-height: 1.3;">${safeClientName} requested ${safeStudioName}</h2>
          <table style="width: 100%; border-collapse: collapse; margin: 16px 0; background: #ffffff; border-radius: 8px; overflow: hidden;">
            <tr><td style="padding: 10px 14px; color: #6e5d56; width: 128px;">Booking ID</td><td style="padding: 10px 14px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px;">${safeBookingId}</td></tr>
            <tr><td style="padding: 10px 14px; color: #6e5d56;">Date</td><td style="padding: 10px 14px; font-weight: 600;">${safeDate}</td></tr>
            <tr><td style="padding: 10px 14px; color: #6e5d56;">Time</td><td style="padding: 10px 14px; font-weight: 600;">${safeTime}</td></tr>
            <tr><td style="padding: 10px 14px; color: #6e5d56;">Service</td><td style="padding: 10px 14px; font-weight: 600;">${safeService}</td></tr>
            ${safeClientEmail ? `<tr><td style="padding: 10px 14px; color: #6e5d56;">Client email</td><td style="padding: 10px 14px;">${safeClientEmail}</td></tr>` : ""}
            ${safeClientPhone ? `<tr><td style="padding: 10px 14px; color: #6e5d56;">Client phone</td><td style="padding: 10px 14px;">${safeClientPhone}</td></tr>` : ""}
          </table>
          ${paymentProofSection}
          <a href="${safeConfirmUrl}" style="display: inline-block; padding: 12px 20px; background: #c47c6e; color: #ffffff; text-decoration: none; border-radius: 8px; font-weight: 600;">Confirm booking</a>
        </div>
      `.trim();

      try {
        await base44.asServiceRole.integrations.Core.SendEmail({
          to: ownerEmail,
          subject,
          text: bodyText,
          body: bodyHtml,
          html: bodyHtml,
        });
      } catch (err) {
        console.error("Owner SendEmail inline failed, trying Resend:", err);
        const resendKey = process.env.RESEND_API_KEY;
        if (resendKey) {
          try {
            await fetch("https://api.resend.com/emails", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${resendKey}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                from: process.env.BOOKING_FROM_EMAIL || "Buffd <notifications@buffdappt.com>",
                to: [ownerEmail],
                subject,
                text: bodyText,
                html: bodyHtml,
              }),
            });
          } catch (resendErr) {
            console.error("Resend owner notify failed:", resendErr);
          }
        }
      }
    }

    return { ok: true, appointment };
  });

export const createManualBooking = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((data) =>
    z
      .object({
        studio_slug: z.string().min(1).max(80),
        client_name: z.string().trim().min(2).max(80),
        client_slug: z.string().max(80).optional(),
        service: z.string().trim().max(80).optional(),
        date: dateString,
        time: z.string().regex(/^\d{2}:\d{2}$/),
        phone: z.string().trim().max(30).optional(),
        email: z.string().trim().email().max(160).optional(),
        status: z.enum(["pending", "confirmed"]).optional(),
      })
      .parse(data),
  )
  .handler(async ({ data, context }) => {
    const base44 = context.getBase44();
    const studio = await loadStudioBySlug(base44, data.studio_slug);
    if (!studio) return { ok: false, error: "This studio is not set up yet." };
    if (!canManageStudio(context.user, studio)) {
      return { ok: false, error: "Only this studio's owner can create bookings." };
    }

    const existing = await base44.asServiceRole.entities.Appointment.filter(
      {
        studio_id: studio.id,
        date: data.date,
        time: data.time,
        status: { $in: ["pending", "confirmed"] },
      },
      { limit: 1 },
    );
    if (existing.items?.length) {
      return { ok: false, error: "That time slot is already booked." };
    }

    let bookingSlug = (data.client_slug || "").trim();
    const cleanEmail = normalizeEmail(data.email);
    if (!bookingSlug && cleanEmail) {
      const match = await base44.entities.LoyaltyClient.filter(
        { studio_id: studio.id, email: cleanEmail },
        { limit: 1 },
      );
      if (match.items?.length) bookingSlug = match.items[0].slug;
    }

    const appointment = await base44.entities.Appointment.create({
      studio_id: studio.id,
      owner_email: studio.owner_email || "",
      client_slug: bookingSlug,
      client_name: data.client_name,
      service: data.service || "",
      date: data.date,
      time: data.time,
      email: cleanEmail,
      phone: data.phone || "",
      payment_proof_uri: "",
      status: data.status || "confirmed",
    });

    return { ok: true, appointment };
  });

export const cancelBooking = createServerFn({ method: "POST" })
  .inputValidator((data) =>
    z.object({ id: z.string().min(1), client_slug: z.string().min(1).max(80) }).parse(data),
  )
  .handler(async ({ data, context }) => {
    const base44 = context.getBase44();
    const appointment = await base44.asServiceRole.entities.Appointment.get(data.id).catch(
      () => null,
    );
    if (!appointment || appointment.client_slug !== data.client_slug) {
      return { ok: false, error: "That booking could not be found." };
    }
    if (appointment.date < todayISO()) {
      return { ok: false, error: "That booking has already passed." };
    }

    await base44.asServiceRole.entities.Appointment.update(appointment.id, { status: "cancelled" });
    return { ok: true };
  });

export const updateBookingStatus = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((data) =>
    z
      .object({
        id: z.string().min(1),
        studio_slug: z.string().min(1).max(80),
        status: z.enum(["pending", "confirmed", "completed", "cancelled"]),
      })
      .parse(data),
  )
  .handler(async ({ data, context }) => {
    const base44 = context.getBase44();
    const studio = await loadStudioBySlug(base44, data.studio_slug);
    if (!studio) return { ok: false, error: "This studio is not set up yet." };
    if (!canManageStudio(context.user, studio)) {
      return { ok: false, error: "Only this studio's owner can manage bookings." };
    }

    const appointment = await base44.asServiceRole.entities.Appointment.get(data.id).catch(
      () => null,
    );
    if (!appointment || appointment.studio_id !== studio.id) {
      return { ok: false, error: "That booking could not be found." };
    }

    const updated = await base44.asServiceRole.entities.Appointment.update(appointment.id, {
      status: data.status,
    });

    // Checking a booking in creates a loyalty card or stamps an existing one (once per day).
    if (data.status !== "completed" || appointment.status === "completed") {
      return { ok: true, appointment: updated, stamped: false, created_card: false };
    }

    const visitDate = appointment.date || todayISO();
    const targetStamps = Math.min(12, Math.max(4, Number(studio.target_stamps) || 10));

    let client = appointment.client_slug
      ? await loadClient(base44, appointment.client_slug)
      : null;

    if (!client && appointment.email) {
      const cleanEmail = normalizeEmail(appointment.email);
      const page = await base44.entities.LoyaltyClient.filter(
        { studio_id: studio.id, email: cleanEmail },
        { limit: 1 },
      );
      client = page.items?.[0] ?? null;
    }

    if (!client && appointment.client_name) {
      const cleanName = appointment.client_name.trim().toLowerCase();
      const page = await base44.entities.LoyaltyClient.filter(
        { studio_id: studio.id },
        { limit: 200 },
      );
      client =
        (page.items ?? []).find(
          (item) => (item.name || "").trim().toLowerCase() === cleanName,
        ) ?? null;
    }

    if (!client) {
      const name = (appointment.client_name || "Guest Client").trim();
      let slug = makeClientSlug(name);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const existing = await base44.entities.LoyaltyClient.filter({ slug }, { limit: 1 });
        if (!existing.items?.length) break;
        slug = makeClientSlug(name);
      }

      const initialStamps = Math.min(1, targetStamps);
      client = await base44.entities.LoyaltyClient.create({
        studio_id: studio.id,
        name,
        email: normalizeEmail(appointment.email),
        slug,
        stamps: initialStamps,
        lifetime_visits: 1,
        last_visit: visitDate,
        joined_date: visitDate,
      });

      await base44.asServiceRole.entities.Appointment.update(appointment.id, {
        client_slug: slug,
      });

      await base44.entities.StampLog.create({
        studio_id: studio.id,
        client_slug: slug,
        action:
          initialStamps >= targetStamps
            ? `Joined & stamp #${initialStamps} — reward unlocked`
            : `Joined via booking — stamp #${initialStamps}`,
        visit_date: visitDate,
      });

      return {
        ok: true,
        appointment: { ...updated, client_slug: slug },
        stamped: true,
        created_card: true,
        already_stamped_today: false,
        client_name: client.name,
        client_slug: slug,
        stamps: initialStamps,
        unlocked: initialStamps >= targetStamps,
      };
    }

    const existingLogs = await base44.entities.StampLog.filter(
      { studio_id: studio.id, client_slug: client.slug, visit_date: visitDate },
      { limit: 1 },
    );
    const alreadyStampedToday =
      client.last_visit === visitDate || Boolean(existingLogs.items?.length);

    if (alreadyStampedToday) {
      return {
        ok: true,
        appointment: updated,
        stamped: false,
        created_card: false,
        already_stamped_today: true,
        client_name: client.name,
        client_slug: client.slug,
        stamps: client.stamps || 0,
        unlocked: (client.stamps || 0) >= targetStamps,
      };
    }

    const next = Math.min((client.stamps || 0) + 1, targetStamps);
    await base44.entities.LoyaltyClient.update(client.id, {
      stamps: next,
      lifetime_visits: (client.lifetime_visits || 0) + 1,
      last_visit: visitDate,
    });
    await base44.entities.StampLog.create({
      studio_id: studio.id,
      client_slug: client.slug,
      action:
        next >= targetStamps
          ? `Stamp #${next} — reward unlocked`
          : `Stamp #${next} added`,
      visit_date: visitDate,
    });

    return {
      ok: true,
      appointment: updated,
      stamped: true,
      created_card: false,
      already_stamped_today: false,
      client_name: client.name,
      client_slug: client.slug,
      stamps: next,
      unlocked: next >= targetStamps,
    };
  });

export const registerClient = createServerFn({ method: "POST" })
  .inputValidator((data) =>
    z
      .object({
        studio_slug: z.string().min(1).max(80),
        name: z.string().min(1).max(80),
        email: z.string().trim().email().max(160).optional(),
        visit_date: dateString,
      })
      .parse(data),
  )
  .handler(async ({ data, context }) => {
    const base44 = context.getBase44();
    const studio = await loadStudioBySlug(base44, data.studio_slug);
    if (!studio) return { ok: false, error: "This studio is not set up yet." };

    const name = data.name.trim();
    const cleanEmail = (data.email || "").trim().toLowerCase();

    if (cleanEmail) {
      const existingByEmail = await base44.entities.LoyaltyClient.filter(
        { studio_id: studio.id, email: cleanEmail },
        { limit: 1 },
      );
      if (existingByEmail.items?.length) {
        return { ok: true, client: existingByEmail.items[0], existed: true };
      }
    }

    let slug = makeClientSlug(name);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const existing = await base44.entities.LoyaltyClient.filter({ slug }, { limit: 1 });
      if (!existing.items?.length) break;
      slug = makeClientSlug(name);
    }

    const client = await base44.entities.LoyaltyClient.create({
      studio_id: studio.id,
      name,
      email: cleanEmail,
      slug,
      stamps: 1,
      lifetime_visits: 1,
      last_visit: data.visit_date,
      joined_date: data.visit_date,
    });

    await base44.entities.StampLog.create({
      studio_id: studio.id,
      client_slug: slug,
      action: "Joined the VIP list — stamp #1",
      visit_date: data.visit_date,
    });

    return { ok: true, client, existed: false };
  });

export const saveStudio = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((data) =>
    z
      .object({
        name: z.string().min(1).max(80),
        logo_url: z.string().max(2_000_000).optional(),
        background_url: z.string().max(2_000_000).optional(),
        background_opacity: z.number().int().min(0).max(100),
        background_blur: z.number().int().min(0).max(80),
        accent_color: z.string().min(4).max(9),
        card_bg_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        card_ink_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        stamp_card_bg_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        stamp_card_ink_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        card_stamp_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        reward_icon: z
          .enum(["gift", "star", "sparkles", "heart", "flower", "scissors", "crown"])
          .optional(),
        card_font: z.enum(["display", "slab", "mono", "sans", "rounded"]).optional(),
        card_bold: z.boolean().optional(),
        card_italic: z.boolean().optional(),
        target_stamps: z.number().int().min(4).max(12),
        staff_pin: z.string().regex(/^\d{4}$/),
        reward_title: z.string().min(1).max(200),
        rewards: z.record(z.string(), z.any()).optional(),
        reward_pool: z.array(z.string().min(1).max(160)).max(50).optional(),
        randomize_per_client: z.boolean().optional(),
        randomize_rewards: z.boolean().optional(),
        random_reward_count: z.number().int().min(1).max(12).optional(),
        randomized_reward_slots: z.array(z.number().int().min(1).max(12)).optional(),
        booking_url: z.string().max(300).optional(),
        booking_mode: z.enum(["off", "builtin", "external"]).optional(),
        booking_start: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).optional(),
        booking_end: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).optional(),
        booking_slot_minutes: z.number().int().min(15).max(240).optional(),
        booking_slot_mode: z.enum(["auto", "custom"]).optional(),
        booking_slots: z
          .string()
          .max(400)
          .regex(/^$|^\d{2}:\d{2}(,\d{2}:\d{2})*$/)
          .optional(),
        booking_day_slots: z.string().max(1000).optional(),
        booking_services: z.string().max(300).optional(),
        booking_days: z.string().regex(/^[0-6](,[0-6])*$/).optional(),
        booking_closed_dates: z.union([z.array(dateString), z.string().max(4000)]).optional(),
        payment_qr_urls: z.array(z.string().max(2_000_000)).max(MAX_PAYMENT_QRS).optional(),
        booking_instructions_html: z.string().max(500_000).optional(),
        show_booking_instructions: z.boolean().optional(),
        calendar_accent: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        calendar_surface: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        calendar_ink_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        calendar_font: z.enum(["display", "slab", "mono", "sans", "rounded"]).optional(),
        studio_slug: z.string().min(1).max(80).optional(),
      })
      .parse(data),
  )
  .handler(async ({ data, context }) => {
    const base44 = context.getBase44();
    const { studio_slug, ...values } = data;
    const studio = studio_slug
      ? await loadStudioBySlug(base44, studio_slug)
      : await loadStudioForUser(base44, context.user);
    if (!studio) return { ok: false, error: "This studio is not set up yet." };
    if (!canManageStudio(context.user, studio)) {
      return { ok: false, error: "Only this studio's owner can change its settings." };
    }

    const bookingClosedDates = parseClosedDates(values.booking_closed_dates);
    const normalizedRewardPool = Array.isArray(values.reward_pool)
      ? [...new Set(values.reward_pool.map((item) => String(item || "").trim()).filter(Boolean))]
      : undefined;
    const normalizedRandomizedSlots = Array.isArray(values.randomized_reward_slots)
      ? [
          ...new Set(
            values.randomized_reward_slots
              .map(Number)
              .filter((n) => Number.isInteger(n) && n >= 1 && n <= values.target_stamps),
          ),
        ].sort((a, b) => a - b)
      : undefined;

    const normalizedValues = {
      ...values,
      booking_closed_dates: bookingClosedDates,
      ...(normalizedRewardPool !== undefined ? { reward_pool: normalizedRewardPool } : {}),
      ...(normalizedRandomizedSlots !== undefined
        ? { randomized_reward_slots: normalizedRandomizedSlots }
        : {}),
      ...(values.payment_qr_urls !== undefined
        ? {
            payment_qr_urls: Array.isArray(values.payment_qr_urls)
              ? values.payment_qr_urls.filter(Boolean).slice(0, MAX_PAYMENT_QRS)
              : [],
          }
        : {}),
      ...(typeof values.booking_instructions_html === "string"
        ? { booking_instructions_html: values.booking_instructions_html }
        : {}),
      ...(typeof values.show_booking_instructions === "boolean"
        ? { show_booking_instructions: values.show_booking_instructions }
        : {}),
    };
    const patch = studio.slug
      ? normalizedValues
      : { ...normalizedValues, slug: makeStudioSlug(normalizedValues.name) };
    // Ownership was verified above; the service role keeps the save working even if the
    // login email's letter case differs from the stored signup email.
    const updated = await base44.asServiceRole.entities.Studio.update(studio.id, patch);
    return { ok: true, studio: updated };
  });

export const getStudioOverview = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    const base44 = context.getBase44();
    const studio = await loadStudioForUser(base44, context.user);
    if (!studio) return null;

    const clientsPage = await base44.entities.LoyaltyClient.filter(
      { studio_id: studio.id },
      { sort: "-created_date", limit: 500 },
    );
    const clients = clientsPage.items ?? [];

    const [logsPage, visits30] = await Promise.all([
      base44.entities.StampLog.filter(
        { studio_id: studio.id },
        { sort: "-created_date", limit: 8 },
      ),
      base44.entities.StampLog.count({
        studio_id: studio.id,
        visit_date: { $gte: addDaysISO(todayISO(), -30) },
      }),
    ]);

    const names = new Map(clients.map((client) => [client.slug, client.name]));
    const activeCutoff = addDaysISO(todayISO(), -60);

    const rewards = clients
      .map((client) => ({
        slug: client.slug,
        name: client.name,
        stamps: client.stamps || 0,
        remaining: Math.max(studio.target_stamps - (client.stamps || 0), 0),
      }))
      .filter((client) => client.remaining <= 2)
      .sort((a, b) => a.remaining - b.remaining);

    return {
      studio,
      totals: {
        active: clients.filter((client) => client.last_visit && client.last_visit >= activeCutoff)
          .length,
        total: clients.length,
        visits30,
        upcoming: rewards.length,
        ready: rewards.filter((client) => client.remaining === 0).length,
      },
      recentLogs: (logsPage.items ?? []).map((log) => ({
        id: log.id,
        action: log.action,
        visit_date: log.visit_date,
        client_name: names.get(log.client_slug) || "A client",
      })),
      rewards,
    };
  });

export const getClientDirectory = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((data) =>
    z
      .object({ studio_slug: z.string().min(1).max(80), query: z.string().max(80).optional() })
      .parse(data ?? {}),
  )
  .handler(async ({ data, context }) => {
    const base44 = context.getBase44();
    const studio = await loadStudioBySlug(base44, data.studio_slug);
    if (!studio) return null;
    if (!canManageStudio(context.user, studio)) {
      return { forbidden: true, studio: null, members: [], totalCount: 0, query: "" };
    }

    const filter = { studio_id: studio.id };
    const query = (data.query || "").trim();
    if (query) filter.name = { $regex: query, $options: "i" };

    const [clientsPage, logsPage, totalCount] = await Promise.all([
      base44.entities.LoyaltyClient.filter(filter, { sort: "name", limit: 200 }),
      base44.entities.StampLog.filter({ studio_id: studio.id }, { sort: "-created_date", limit: 500 }),
      base44.entities.LoyaltyClient.count({ studio_id: studio.id }),
    ]);

    const history = new Map();
    for (const log of logsPage.items ?? []) {
      const list = history.get(log.client_slug) ?? [];
      list.push({ id: log.id, action: log.action, visit_date: log.visit_date });
      history.set(log.client_slug, list);
    }

    const members = (clientsPage.items ?? []).map((client) => ({
      slug: client.slug,
      name: client.name,
      stamps: client.stamps || 0,
      lifetime_visits: client.lifetime_visits || 0,
      last_visit: client.last_visit,
      joined_date: client.joined_date,
      remaining: Math.max(studio.target_stamps - (client.stamps || 0), 0),
      history: (history.get(client.slug) ?? []).slice(0, 8),
    }));

    return { studio, members, totalCount, query };
  });

export const getEngagementReport = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    const base44 = context.getBase44();
    const studio = await loadStudioForUser(base44, context.user);
    if (!studio) return null;

    const [clientsPage, logsPage] = await Promise.all([
      base44.entities.LoyaltyClient.filter(
        { studio_id: studio.id },
        { sort: "-created_date", limit: 500 },
      ),
      base44.entities.StampLog.filter(
        { studio_id: studio.id },
        { sort: "visit_date", limit: 500 },
      ),
    ]);

    const clients = clientsPage.items ?? [];
    const logs = (logsPage.items ?? []).filter((log) => Boolean(log.visit_date));

    const today = todayISO();
    const current = new Date(`${today}T00:00:00Z`);
    const months = [];
    for (let index = 5; index >= 0; index -= 1) {
      const date = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() - index, 1));
      months.push({
        key: `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`,
        label: date.toLocaleDateString("en-US", { month: "short", timeZone: "UTC" }),
      });
    }

    const firstVisit = new Map();
    for (const log of logs) {
      const key = log.client_slug;
      if (!key) continue;
      const previous = firstVisit.get(key);
      if (!previous || log.visit_date < previous) firstVisit.set(key, log.visit_date);
    }

    const trend = months.map((month) => {
      const monthLogs = logs.filter((log) => log.visit_date.startsWith(month.key));
      const visitors = [...new Set(monthLogs.map((log) => log.client_slug))];
      const returning = visitors.filter((slug) => (firstVisit.get(slug) || "").slice(0, 7) < month.key);
      const newClients = clients.filter((client) => (client.joined_date || "").startsWith(month.key));

      return {
        label: month.label,
        stamps: monthLogs.length,
        visitors: visitors.length,
        retention: visitors.length ? Math.round((returning.length / visitors.length) * 100) : 0,
        newClients: newClients.length,
      };
    });

    const repeatClients = clients.filter((client) => (client.lifetime_visits || 0) >= 2).length;
    const totalVisits = clients.reduce((sum, client) => sum + (client.lifetime_visits || 0), 0);

    return {
      studio,
      totals: {
        stamps: logs.length,
        repeatClients,
        retentionRate: clients.length ? Math.round((repeatClients / clients.length) * 100) : 0,
        avgVisits: clients.length ? (totalVisits / clients.length).toFixed(1) : "0.0",
        newClients: trend[trend.length - 1]?.newClients ?? 0,
        members: clients.length,
      },
      trend,
    };
  });

// Admin-only: every studio on the platform, so the operator can open any studio's dashboard.
export const listStudiosForAdmin = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    if (context.user.role !== "admin") return { forbidden: true, studios: [] };

    const base44 = context.getBase44();
    const [studiosPage, grouped] = await Promise.all([
      base44.entities.Studio.list({ sort: "created_date", limit: 200 }),
      base44.entities.LoyaltyClient.aggregate({ groupBy: "studio_id" }),
    ]);

    const counts = new Map((grouped?.rows ?? []).map((row) => [row.studio_id, row.count]));

    return {
      forbidden: false,
      studios: (studiosPage.items ?? []).map((studio) => ({
        id: studio.id,
        name: studio.name,
        slug: studio.slug || studio.id,
        owner_email: studio.owner_email || "",
        target_stamps: studio.target_stamps || 10,
        package: studio.package === "loyalty_booking" ? "loyalty_booking" : "loyalty",
        clients: counts.get(studio.id) || 0,
        created_date: studio.created_date,
      })),
    };
  });

// Admin-only: open a new studio by hand, with the same starting setup as a signup.
export const createStudio = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((data) =>
    z
      .object({
        name: z.string().trim().min(2).max(80),
        owner_email: z.string().trim().email().max(160).optional(),
        package: z.enum(["loyalty", "loyalty_booking"]).optional(),
      })
      .parse(data),
  )
  .handler(async ({ data, context }) => {
    if (context.user.role !== "admin") {
      return { ok: false, error: "Only the platform admin can create a studio." };
    }

    const base44 = context.getBase44();
    const slug = await makeUniqueStudioSlug(base44, data.name);
    const packageId = data.package === "loyalty_booking" ? "loyalty_booking" : "loyalty";

    const studio = await base44.asServiceRole.entities.Studio.create({
      name: data.name,
      slug,
      owner_email: normalizeEmail(data.owner_email || context.user.email),
      accent_color: "#C47C6E",
      background_opacity: 35,
      target_stamps: 10,
      reward_title: "Free classic manicure",
      staff_pin: "1234",
      package: packageId,
      booking_mode: packageId === "loyalty_booking" ? "builtin" : "off",
      booking_services:
        packageId === "loyalty_booking" ? "Gel manicure, Classic pedicure, Extensions" : "",
    });

    return { ok: true, studio: { id: studio.id, slug: studio.slug || studio.id } };
  });

// Admin-only: delete a studio together with everything that belongs to it.
export const deleteStudio = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((data) => z.object({ id: z.string().min(1) }).parse(data))
  .handler(async ({ data, context }) => {
    if (context.user.role !== "admin") {
      return { ok: false, error: "Only the platform admin can delete a studio." };
    }

    const base44 = context.getBase44();
    const studio = await base44.entities.Studio.get(data.id).catch(() => null);
    if (!studio) return { ok: false, error: "That studio could not be found." };

    const entities = base44.asServiceRole.entities;
    await Promise.all([
      entities.LoyaltyClient.deleteMany({ studio_id: studio.id }),
      entities.StampLog.deleteMany({ studio_id: studio.id }),
      entities.Appointment.deleteMany({ studio_id: studio.id }),
    ]);
    await entities.Studio.delete(studio.id);

    return { ok: true };
  });

// Admin-only: switch a studio between the loyalty card alone and loyalty plus booking.
export const setStudioPackage = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((data) =>
    z
      .object({
        id: z.string().min(1),
        package: z.enum(["loyalty", "loyalty_booking"]),
      })
      .parse(data),
  )
  .handler(async ({ data, context }) => {
    if (context.user.role !== "admin") {
      return { ok: false, error: "Only the platform admin can change a studio's package." };
    }

    const base44 = context.getBase44();
    const studio = await base44.entities.Studio.get(data.id).catch(() => null);
    if (!studio) return { ok: false, error: "That studio could not be found." };

    let bookingMode = "off";
    if (data.package === "loyalty_booking") {
      bookingMode = studio.booking_mode === "external" ? "external" : "builtin";
    }

    const updated = await base44.asServiceRole.entities.Studio.update(studio.id, {
      package: data.package,
      booking_mode: bookingMode,
    });
    return { ok: true, studio: updated };
  });

export const registerStudioInterest = createServerFn({ method: "POST" })
  .inputValidator((data) =>
    z
      .object({
        studio_name: z.string().trim().min(2).max(80),
        owner_name: z.string().trim().min(2).max(80),
        email: z.string().trim().email().max(160),
        phone: z.string().trim().max(30).optional(),
        city: z.string().trim().max(80).optional(),
        instagram: z.string().trim().max(60).optional(),
        package: z.enum(["loyalty", "loyalty_booking"]).optional(),
      })
      .parse(data),
  )
  .handler(async ({ data, context }) => {
    const base44 = context.getBase44();
    const packageId = data.package === "loyalty_booking" ? "loyalty_booking" : "loyalty";
    await base44.entities.StudioLead.create({ ...data, package: packageId, status: "new" });

    // Every new studio gets its own name, its own link, and a starter "Test" loyalty card.
    const slug = await makeUniqueStudioSlug(base44, data.studio_name);
    const studio = await base44.entities.Studio.create({
      name: data.studio_name,
      slug,
      owner_email: normalizeEmail(data.email),
      accent_color: "#C47C6E",
      background_opacity: 35,
      target_stamps: 10,
      reward_title: "Free classic manicure",
      staff_pin: "1234",
      package: packageId,
      booking_mode: packageId === "loyalty_booking" ? "builtin" : "off",
      booking_services:
        packageId === "loyalty_booking" ? "Gel manicure, Classic pedicure, Extensions" : "",
      booking_url: data.instagram
        ? `https://instagram.com/${data.instagram.replace(/^@/, "")}`
        : "",
    });

    const starterVisitDate = todayISO();
    let starterSlug = makeClientSlug("Test");
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const existing = await base44.entities.LoyaltyClient.filter({ slug: starterSlug }, { limit: 1 });
      if (!existing.items?.length) break;
      starterSlug = makeClientSlug("Test");
    }

    const starterClient = await base44.entities.LoyaltyClient.create({
      studio_id: studio.id,
      name: "Test",
      email: "",
      slug: starterSlug,
      stamps: 1,
      lifetime_visits: 1,
      last_visit: starterVisitDate,
      joined_date: starterVisitDate,
    });

    await base44.entities.StampLog.create({
      studio_id: studio.id,
      client_slug: starterClient.slug,
      action: "Starter test card — stamp #1",
      visit_date: starterVisitDate,
    });

    const adminUrl = `https://buffd-loyalty-lab.base44.app/studio/${slug}`;

    try {
      await base44.asServiceRole.integrations.Core.SendEmail({
        to: data.email,
        template_name: "StudioWelcome",
        category: "transactional",
        variables: {
          owner_name: data.owner_name.split(" ")[0],
          studio_name: data.studio_name,
          owner_email: data.email,
          admin_url: adminUrl,
        },
      });
    } catch {
      // The studio is created either way; the welcome email can be resent later.
    }

    return { ok: true, studio_slug: studio.slug };
  });

export const findClient = createServerFn({ method: "GET" })
  .inputValidator((data) =>
    z
      .object({ studio_slug: z.string().min(1).max(80), query: z.string().trim().max(80) })
      .parse(data ?? {}),
  )
  .handler(async ({ data, context }) => {
    const base44 = context.getBase44();
    const studio = await loadStudioBySlug(base44, data.studio_slug);
    if (!studio) return { studio: null, matches: [] };

    const term = data.query.trim();
    if (term.length < 2) return { studio, matches: [] };

    const pattern = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const page = await base44.entities.LoyaltyClient.filter(
      {
        studio_id: studio.id,
        $or: [
          { name: { $regex: pattern, $options: "i" } },
          { email: { $regex: pattern, $options: "i" } },
          { slug: { $regex: pattern, $options: "i" } },
        ],
      },
      { sort: "name", limit: 8 },
    );

    return {
      studio,
      matches: (page.items ?? []).map((client) => ({
        slug: client.slug,
        name: client.name,
        email: client.email || "",
        stamps: client.stamps || 0,
        last_visit: client.last_visit,
      })),
    };
  });
