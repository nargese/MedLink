import { createServerFn } from "@tanstack/react-start";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { Database } from "@/integrations/supabase/types";
import { staffSchema, setRoleSchema } from "./admin.schemas";

type AdminContext = {
  supabase: SupabaseClient<Database>;
  userId: string;
  claims: { aal?: string };
};



async function assertSuperAdmin(ctx: AdminContext): Promise<void> {
  if (ctx.claims?.aal !== "aal2") {
    throw new Error("MFA requise.");
  }

  const { data, error } = await ctx.supabase.rpc("has_role", {
    _user_id: ctx.userId,
    _role: "super_admin",
  });

  if (error) {
    throw new Error("Vérification des droits impossible.");
  }

  if (data !== true) {
throw new Error("Accès refusé. Accès réservé au Super Admin.");  }
}



export const listUsers = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertSuperAdmin(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ perPage: 200 });
    if (error) throw new Error("Impossible de charger les utilisateurs.");
    const [rolesResult, profilesResult] = await Promise.all([
      supabaseAdmin.from("user_roles").select("user_id, role"),
      supabaseAdmin.from("profiles").select("id, full_name"),
    ]);
    if (rolesResult.error || profilesResult.error) {
      throw new Error("Impossible de charger les profils et les rôles.");
    }
    const roles = rolesResult.data ?? [];
    const profiles = profilesResult.data ?? [];
    return data.users.map((user) => ({
      id: user.id,
      email: user.email ?? "",
      name: profiles.find((profile) => profile.id === user.id)?.full_name ?? "",
      roles: roles.filter((entry) => entry.user_id === user.id).map((entry) => entry.role as string),
      created_at: user.created_at,
      last_sign_in_at: user.last_sign_in_at ?? null,
      is_banned:
        typeof user.banned_until === "string" &&
        Date.parse(user.banned_until) > Date.now(),
    }));
  });

export const createAccount = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => staffSchema.parse(input))
  .handler(async ({ data, context }) => {
    await assertSuperAdmin(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const creation = await supabaseAdmin.auth.admin.createUser({
      email: data.email,
      password: data.password,
      email_confirm: true,
      ban_duration: "876000h",
      user_metadata: { full_name: data.full_name },
    }).catch(() => {
      throw new Error("Résultat de création inconnu. Vérifiez si le compte existe avant de réessayer.");
    });
    if (creation.error || !creation.data.user) {
      throw new Error("Création du compte impossible. Vérifiez si l'adresse est déjà utilisée.");
    }

    const uid = creation.data.user.id;
    const bannedUntil = creation.data.user.banned_until;
    if (typeof bannedUntil !== "string" || Date.parse(bannedUntil) <= Date.now()) {
      throw new Error("Échec de la suspension initiale. Vérifiez le compte dans Supabase.");
    }

    
let finalization;

try {
  finalization = await supabaseAdmin.rpc("admin_finalize_account_atomic", {
    _actor_id: context.userId,
    _user_id: uid,
    _role: data.role,
    _praticien_id:
      data.role === "praticien" ? (data.praticien_id ?? null) : null,
    _specialite:
      data.role === "praticien" ? (data.specialite ?? null) : null,
    _cliniques:
      data.role === "praticien" ? (data.cliniques ?? []) : [],
  });
} catch {
  throw new Error(
    "Résultat de la finalisation inconnu : le compte reste suspendu. Vérifiez-le dans Supabase."
  );
}

if (finalization.error) {
  throw new Error(
    "Échec de la finalisation du compte : le compte reste suspendu. Vérifiez-le dans Supabase."
  );
}


    await assertSuperAdmin(context);
    const activation = await supabaseAdmin.auth.admin.updateUserById(uid, {
      ban_duration: "none",
    }).catch(() => {
      throw new Error("Activation incertaine : vérifiez le statut du compte dans Supabase.");
    });
    if (activation.error || !activation.data.user) {
      throw new Error("Échec : activation non confirmée : vérifiez le statut du compte dans Supabase.");
    }
    return { id: uid };
  });

export const setRole = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => setRoleSchema.parse(input))
  .handler(async ({ data, context }) => {
    await assertSuperAdmin(context);
    if (data.user_id === context.userId) {
      throw new Error("Vous ne pouvez pas modifier votre propre rôle.");
    }
    const { error } = await context.supabase.rpc("change_user_role", {
      _target_user: data.user_id,
      _role: data.role,
      _action: data.action,
    });
    if (error) throw new Error("Modification du rôle refusée ou impossible.");
    return { ok: true as const };
  });

const deleteAccountSchema = z.object({ user_id: z.string().uuid() });

export const deleteAccount = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => deleteAccountSchema.parse(input))
  .handler(async ({ data, context }) => {
    await assertSuperAdmin(context);
    if (data.user_id === context.userId) {
      throw new Error("Vous ne pouvez pas supprimer votre propre compte.");
    }
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: target, error: targetError } =
      await supabaseAdmin.auth.admin.getUserById(data.user_id);
    if (targetError || !target.user) throw new Error("Compte introuvable.");

    const [rolesResult, appointmentsResult, documentsResult, practitionersResult] = await Promise.all([
      supabaseAdmin.from("user_roles").select("role").eq("user_id", data.user_id),
      supabaseAdmin.from("rendez_vous").select("id", { count: "exact", head: true }).eq("patient_id", data.user_id),
      supabaseAdmin.from("documents").select("id", { count: "exact", head: true }).eq("patient_id", data.user_id),
      supabaseAdmin.from("praticiens").select("id").eq("user_id", data.user_id),
    ]);
    if (rolesResult.error || appointmentsResult.error || documentsResult.error || practitionersResult.error) {
      throw new Error("Vérification des données liées impossible. Suppression annulée.");
    }
    if (rolesResult.data?.some((entry) => entry.role === "super_admin")) {
      throw new Error("La suppression d'un Super Admin est interdite par cette procédure.");
    }
    if ((appointmentsResult.count ?? 0) > 0 ||
        (documentsResult.count ?? 0) > 0 ||
        (practitionersResult.data?.length ?? 0) > 0) {
      throw new Error("Ce compte possède des données métier ou médicales. Désactivez-le plutôt que de le supprimer.");
    }

    await assertSuperAdmin(context);
    const { error: auditError } = await supabaseAdmin.from("audit_logs").insert({
      actor_id: context.userId,
      action: "suppression_compte_demandee",
      cible: data.user_id,
      details: { operation: "suppression_definitive", statut: "demandee" },
    });
    if (auditError) throw new Error("Suppression annulée : journalisation indisponible.");

    const { error: notificationsError } = await supabaseAdmin
      .from("notifications").delete().eq("user_id", data.user_id);
    if (notificationsError) {
      throw new Error("Suppression interrompue : impossible de supprimer les notifications.");
    }
    const { error: deleteError } = await supabaseAdmin.auth.admin.deleteUser(data.user_id);
    if (deleteError) throw new Error("Suppression du compte impossible : " + deleteError.message);
    return { ok: true as const };
  });
