import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { ensureMirrorUserForEmployee } from '@/modules/employees/internal/ensure-mirror-user-for-employee.helper';
import { Employee } from '@/modules/employees/entities/employee.entity';
import { PERMISSION_KEYS } from '@/modules/roles/internal/permission-catalog';

export interface TeamMember {
  user_id: number;
  name: string;
  is_owner: boolean;
  role_label: string;
  company_id: number;
  company_name: string;
  /** Dueño o empleado con rol Administrador: ve y es visto por todos. */
  is_admin: boolean;
}

export interface TeamDirectory {
  /** Negocio principal: la llave de la organización. */
  root_company_id: number;
  members: TeamMember[];
  /** El dueño habilitó que los empleados vean a otras sucursales. */
  cross_branch: boolean;
}

export const CROSS_BRANCH_SETTING = 'team_chat_cross_branch_enabled';

/**
 * Quién ve a quién: los de la misma sucursal siempre; los administradores, con
 * todos; el resto solo si el dueño lo habilitó. Es recíproco, para que nadie
 * reciba mensajes de alguien a quien no puede contestar.
 */
export const canSee = (team: TeamDirectory, viewer: TeamMember, other: TeamMember): boolean =>
  team.cross_branch || viewer.is_admin || other.is_admin || viewer.company_id === other.company_id;

/** El equipo tal como lo ve una persona (ella incluida); `null` si no es del equipo. */
export const visibleTeam = (team: TeamDirectory, userId: number): TeamDirectory | null => {
  const viewer = team.members.find((member) => member.user_id === userId);
  if (!viewer) {
    return null;
  }
  return { ...team, members: team.members.filter((other) => canSee(team, viewer, other)) };
};

interface OwnerRow {
  id: string;
  company_id: string;
  name: string;
  lastname: string;
}

interface EmployeeRow {
  id: string;
  user_id: string | null;
  company_id: string;
  name: string;
  role: string;
  role_name: string | null;
  role_permissions: string[] | null;
}

/**
 * Quiénes pueden chatear: el dueño y los empleados con acceso activo del
 * negocio principal y de sus sucursales activas. Se recalcula en cada petición,
 * así que quitarle el acceso a alguien lo saca del chat al instante.
 */
@Injectable()
export class TeamDirectoryReader {
  private readonly logger = new Logger(TeamDirectoryReader.name);

  constructor(private readonly dataSource: DataSource) {}

  async read(companyId: number): Promise<TeamDirectory | null> {
    const owners = await this.dataSource.query<OwnerRow[]>(
      `SELECT u.id, u.company_id, u.name, u.lastname
         FROM users u
        WHERE u.type = 'owner'
          AND (u.company_id = $1 OR EXISTS (
                SELECT 1 FROM company_members cm
                 WHERE cm.user_id = u.id AND cm.company_id = $1))
        ORDER BY (u.company_id = $1) DESC, u.id
        LIMIT 1`,
      [companyId],
    );
    const owner = owners[0];
    if (!owner) {
      return null;
    }
    const rootId = Number(owner.company_id);

    const companies = await this.dataSource.query<{ id: string; name: string }[]>(
      `SELECT c.id, c.name
         FROM companies c
        WHERE c.id = $1 OR EXISTS (
              SELECT 1 FROM company_members cm
               WHERE cm.company_id = c.id AND cm.user_id = $2 AND cm.is_active)`,
      [rootId, owner.id],
    );
    const companyNames = new Map(companies.map((c) => [Number(c.id), c.name]));

    const employees = await this.dataSource.query<EmployeeRow[]>(
      `SELECT e.id, e.user_id, e.company_id, e.name, e.role, r.name AS role_name,
              r.permissions AS role_permissions
         FROM employees e
         LEFT JOIN roles r ON r.id = e.role_id AND r.company_id = e.company_id
        WHERE e.company_id = ANY($1::bigint[]) AND e.login_enabled AND NOT e.is_archived`,
      [[...companyNames.keys()]],
    );

    const members: TeamMember[] = [
      {
        user_id: Number(owner.id),
        name: `${owner.name} ${owner.lastname}`.trim(),
        is_owner: true,
        is_admin: true,
        role_label: 'Dueño',
        company_id: rootId,
        company_name: companyNames.get(rootId) ?? '',
      },
    ];
    for (const employee of employees) {
      const userId = employee.user_id ?? (await this.createMirrorUser(employee));
      if (userId === null) {
        continue;
      }
      members.push({
        user_id: Number(userId),
        name: employee.name,
        is_owner: false,
        is_admin: PERMISSION_KEYS.every((key) => employee.role_permissions?.includes(key)),
        role_label:
          employee.role_name ?? (employee.role === 'manager' ? 'Administrador' : 'Empleado'),
        company_id: Number(employee.company_id),
        company_name: companyNames.get(Number(employee.company_id)) ?? '',
      });
    }
    const [setting] = await this.dataSource.query<{ value: string }[]>(
      'SELECT value FROM app_settings WHERE company_id = $1 AND key = $2',
      [rootId, CROSS_BRANCH_SETTING],
    );
    return { root_company_id: rootId, members, cross_branch: setting?.value === 'true' };
  }

  /** Un empleado que nunca ha entrado aún no tiene usuario: se crea aquí. */
  private async createMirrorUser(row: EmployeeRow): Promise<string | null> {
    try {
      return await this.dataSource.transaction(async (manager) => {
        const employee = await manager.findOneOrFail(Employee, { where: { id: row.id } });
        const user = await ensureMirrorUserForEmployee({
          manager,
          employee,
          companyId: Number(row.company_id),
        });
        return user.id;
      });
    } catch (error) {
      this.logger.warn({ err: error, employeeId: row.id }, 'Empleado sin usuario para el chat.');
      return null;
    }
  }
}
