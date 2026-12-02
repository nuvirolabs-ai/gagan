import { Request, Response, NextFunction } from "express";
import { prisma } from "./prisma";
import { Permissions } from "../modules/identity/roleCatalog";
import { SessionError } from "../modules/identity/sessionService";
import { lazyIdentitySessionService } from "../modules/identity/sessionRuntime";
import { staffWorkspaceState } from "../modules/identity/staffAppAccess";
import { hierarchyService } from "../modules/org/hierarchyService";

export interface RepRequest extends Request {
  repId?: string;
  staffId?: string;
  permissions?: string[];
  teamOrdering?: boolean;
  scopedRepIds?: Promise<string[]>;
}

export async function requireRep(req: RepRequest, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing Authorization header" });
  }

  try {
    const claims = await lazyIdentitySessionService.authenticateAccessToken(
      header.slice(7),
      "staff"
    );
    const staff = await prisma.staffUser.findUnique({
      where: { id: claims.sub },
      select: {
        id: true, status: true, phone: true, salesRepId: true,
        salesRep: { select: { phone: true } },
        roles: { select: { role: { select: { name: true } } } },
      },
    });
    const access = staff && staffWorkspaceState({
      status: staff.status,
      staffPhone: staff.phone,
      salesRepId: staff.salesRepId,
      salesRepPhone: staff.salesRep?.phone ?? null,
      roles: staff.roles.map(({ role }) => role.name),
      permissions: claims.permissions,
    });
    if (!claims.permissions.includes(Permissions.ORDER_CREATE_FOR_RETAILER)) {
      return res.status(403).json({
        error: "permission_required",
        permission: Permissions.ORDER_CREATE_FOR_RETAILER,
      });
    }
    if (access?.workspaceMode === "setup_required") {
      return res.status(409).json({ error: access.setupCode });
    }
    // Keep the existing permission-backed rep access of non-salesperson
    // privileged roles; the new direct-role identity rules govern salespeople.
    const legacyPrivilegedAccess = access?.workspaceMode === "access_only" && Boolean(staff?.salesRepId);
    if (!staff?.salesRepId || (!access?.canUseSalesWorkspace && !legacyPrivilegedAccess)) {
      return res.status(403).json({ error: "salesperson_required" });
    }
    req.staffId = staff.id;
    req.repId = staff.salesRepId;
    req.permissions = claims.permissions;
    req.teamOrdering = access?.workspaceMode === "sales_leader";
    next();
  } catch (error) {
    if (error instanceof SessionError) {
      return res.status(error.status).json({ error: error.code });
    }
    next(error);
  }
}

/**
 * A salesperson works with their own assignments. An authorized sales leader
 * can also order for a retailer assigned to someone in their reporting tree.
 */
export function scopedSalesRepIds(req: RepRequest): Promise<string[]> {
  return req.scopedRepIds ??= req.teamOrdering
    ? hierarchyService.teamStaffIds(req.staffId!).then(staffIds => hierarchyService.salesRepIdsForStaff(staffIds))
    : Promise.resolve([req.repId!]);
}

export async function assignedRetailer(req: RepRequest, retailerId: string) {
  return prisma.retailer.findFirst({ where: { id: retailerId, salesRepId: { in: await scopedSalesRepIds(req) } } });
}


