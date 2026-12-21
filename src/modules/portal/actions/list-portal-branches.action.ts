import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';

import { bigintToNumber } from '@/modules/auth/internal/bigint-to-number';
import { CompanyMember } from '@/modules/companies/entities/company-member.entity';
import { Company } from '@/modules/companies/entities/company.entity';

import type { PortalBranchDto } from '../dto/portal-branch.dto';

/**
 * El negocio principal y sus sucursales, para la tarjeta «Tu negocio».
 * Solo companies de las que el dueño del token es miembro.
 */
@Injectable()
export class ListPortalBranchesAction {
  private readonly logger = new Logger(ListPortalBranchesAction.name);

  constructor(
    @InjectRepository(Company)
    private readonly companiesRepo: Repository<Company>,
  ) {}

  async execute(userId: number, companyId: number): Promise<PortalBranchDto[]> {
    const companies = await this.companiesRepo
      .createQueryBuilder('c')
      .innerJoin(CompanyMember, 'cm', 'cm.company_id = c.id AND cm.user_id = :userId', {
        userId: String(userId),
      })
      .where('(c.id = :companyId OR c.is_branch = true)', { companyId: String(companyId) })
      .orderBy('c.is_branch', 'ASC')
      .addOrderBy('c.created_at', 'ASC')
      .getMany();

    return companies.map((company) => ({
      id: bigintToNumber(company.id, this.logger, 'Company'),
      name: company.name,
      created_at: company.created_at.toISOString(),
      is_main: String(company.id) === String(companyId),
    }));
  }
}
