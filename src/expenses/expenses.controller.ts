import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { ExpensesService } from './expenses.service';
import { CreateExpenseDto } from './dto/create-expense.dto';
import { UpdateExpenseDto } from './dto/update-expense.dto';
import { QueryExpensesDto } from './dto/query-expenses.dto';
import { CreateExpenseCategoryDto } from './dto/create-expense-category.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';

@ApiTags('Expenses')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
@Controller('expenses')
export class ExpensesController {
  constructor(private expensesService: ExpensesService) {}

  @Post()
  @ApiOperation({ summary: 'Record a business expense' })
  create(@Body() dto: CreateExpenseDto, @CurrentUser('sub') adminId: string) {
    return this.expensesService.create(dto, adminId);
  }

  @Get()
  @ApiOperation({ summary: 'List business expenses' })
  findAll(@Query() query: QueryExpensesDto) {
    return this.expensesService.findAll(query);
  }

  // Before :id so "categories" is not read as an id.
  @Get('categories')
  @ApiOperation({
    summary: 'Saved expense types with how many expenses match each',
  })
  categories() {
    return this.expensesService.categories();
  }

  @Post('categories')
  @ApiOperation({ summary: 'Save an expense type as a quick pick and filter' })
  createCategory(
    @Body() dto: CreateExpenseCategoryDto,
    @CurrentUser('sub') adminId: string,
  ) {
    return this.expensesService.createCategory(dto.name, adminId);
  }

  @Delete('categories/:id')
  @ApiOperation({
    summary: 'Remove a saved expense type; expenses stay as they are',
  })
  deleteCategory(@Param('id', ParseUUIDPipe) id: string) {
    return this.expensesService.deleteCategory(id);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get an expense entry' })
  findOne(@Param('id') id: string) {
    return this.expensesService.findOne(id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update an expense entry' })
  update(
    @Param('id') id: string,
    @Body() dto: UpdateExpenseDto,
    @CurrentUser('sub') adminId: string,
  ) {
    return this.expensesService.update(id, dto, adminId);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete an expense entry' })
  remove(@Param('id') id: string, @CurrentUser('sub') adminId: string) {
    return this.expensesService.remove(id, adminId);
  }
}
