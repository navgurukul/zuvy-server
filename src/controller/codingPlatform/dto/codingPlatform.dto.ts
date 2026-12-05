import { ApiProperty } from '@nestjs/swagger';
import {
  IsString,
  IsNotEmpty,
  IsNumber,
  IsArray,
  ValidateNested,
  IsObject,
  IsOptional,
  IsBoolean,
  IsIn,
  IsInt,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
export class SubmitCodeDto {
  @ApiProperty({
    type: Number,
    example: 1,
    required: true,
  })
  @IsNotEmpty()
  @IsNumber()
  languageId: number;

  @ApiProperty({
    type: String,
    example: 'Submit code',
    required: true,
  })
  @IsNotEmpty()
  @IsString()
  sourceCode: string;
}

class OutputParameter {
  @ApiProperty({ type: 'string', example: 'str' })
  @IsString()
  parameterType: string;

  @ApiProperty({ type: 'any', example: '"example input"' })
  @IsString()
  parameterValue: any;
}

class InputsParameter {
  @ApiProperty({ type: 'string', example: 'str' })
  @IsString()
  parameterType: string;

  @ApiProperty({ type: 'any', example: '"example input"' })
  @IsString()
  parameterValue: any;

  @ApiProperty({ type: 'string', example: 'a' })
  @IsString()
  parameterName: string;
}

export class TestCaseDto {
  @ApiProperty({
    type: 'array',
    example: [
      {
        parameterType: 'str',
        parameterValue: 'example input 1',
        parameterName: 'a',
      },
      {
        parameterType: 'str',
        parameterValue: 'example input 2',
        parameterName: 'b',
      },
    ],
    required: true,
  })
  @IsArray()
  inputs: { [key: string]: InputsParameter };

  @ApiProperty({
    type: 'object',
    example: {
      expectedOutputType: 'str',
      expectedOutputValue: 'expected output',
    },
    required: true,
  })
  @IsObject()
  expectedOutput: OutputParameter;
}

export class CreateProblemDto {
  @ApiProperty({ type: String, example: 'Add two numbers', required: true })
  @IsNotEmpty()
  @IsString()
  title: string;

  @ApiProperty({
    type: String,
    example: 'Write a program to add two float values',
    required: true,
  })
  @IsNotEmpty()
  @IsString()
  description: string;

  @ApiProperty({ type: String, example: 'Easy', required: true })
  @IsNotEmpty()
  @IsString()
  difficulty: 'Easy' | 'Medium' | 'Hard';

  @ApiProperty({ type: Number, example: 2 })
  @IsNumber()
  tagId: number;

  @ApiProperty({
    type: [TestCaseDto],
    example: [
      {
        inputs: [
          {
            parameterType: 'jsonType',
            parameterValue: [{ name: 'prem', age: 45 }],
            parameterName: 'studentInfo',
          },
          { parameterType: 'int', parameterValue: 45, parameterName: 'age' },
        ],
        expectedOutput: { parameterType: 'int', parameterValue: 10 },
      },
    ],
    required: false,
    description:
      "Optional: a question's tests may instead all be uploaded as files (POST …/questions/:questionId/test-uploads).",
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TestCaseDto)
  testCases?: TestCaseDto[];

  @ApiProperty({
    type: String,
    example: '2024-03-01T00:00:00Z',
    required: true,
  })
  @IsString()
  createdAt: string;

  @ApiProperty({
    type: String,
    example: '2024-03-01T00:00:00Z',
    required: true,
  })
  @IsString()
  updatedAt: string;

  @ApiProperty({
    type: String,
    example: `2 <= nums.length <= 104
-109 <= nums[i] <= 109
-109 <= target <= 109`,
    required: true,
  })
  @IsString()
  constraints: string;

  @ApiProperty({
    type: Object,
    example: { data: 'about question' },
    required: false,
  })
  @IsObject()
  content: object;
}

export class updateTestCaseDto {
  @ApiProperty({ type: Number, example: 2 })
  @IsNumber()
  @IsOptional()
  id: number;

  @ApiProperty({
    type: 'array',
    example: [
      {
        parameterType: 'str',
        parameterValue: 'example input 1',
        parameterName: 'a',
      },
      {
        parameterType: 'str',
        parameterValue: 'example input 2',
        parameterName: 'b',
      },
    ],
    required: true,
  })
  @IsArray()
  inputs: { [key: string]: InputsParameter };

  @ApiProperty({
    type: 'object',
    example: {
      expectedOutputType: 'str',
      expectedOutputValue: 'expected output',
    },
    required: true,
  })
  @IsObject()
  expectedOutput: OutputParameter;
}

export class updateProblemDto {
  @ApiProperty({ type: String, example: 'Add two numbers', required: true })
  @IsNotEmpty()
  @IsString()
  title: string;

  @ApiProperty({
    type: String,
    example: 'Write a program to add two float values',
    required: true,
  })
  @IsNotEmpty()
  @IsString()
  description: string;

  @ApiProperty({ type: String, example: 'Easy', required: true })
  @IsNotEmpty()
  @IsString()
  difficulty: 'Easy' | 'Medium' | 'Hard';

  @ApiProperty({ type: Number, example: 2 })
  @IsNumber()
  tagId: number;

  @ApiProperty({
    type: [updateTestCaseDto],
    example: [
      {
        id: 1,
        inputs: [
          { parameterType: 'int', parameterValue: 5, parameterName: 'a' },
          { parameterType: 'int', parameterValue: 5, parameterName: 'b' },
        ],
        expectedOutput: { parameterType: 'int', parameterValue: 10 },
      },
    ],
    required: false,
    description:
      'Left out: the inline tests stay as they are. Sent: they replace the inline tests (at least 2, unless the question has uploaded tests).',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => updateTestCaseDto)
  testCases?: updateTestCaseDto[];

  @ApiProperty({
    type: String,
    example: '2024-03-01T00:00:00Z',
    required: true,
  })
  @IsString()
  updatedAt: string;

  @ApiProperty({
    type: String,
    example: `2 <= nums.length <= 104
    -109 <= nums[i] <= 109
    -109 <= target <= 109`,
    required: false,
  })
  @IsString()
  constraints: string;

  @ApiProperty({ type: Object, example: 'python', required: false })
  @IsObject()
  @IsOptional()
  content: object;
}

// Uploaded test files: docs/test-case-upload.md, "API contract".
export class SignatureParameterDto {
  @ApiProperty({ type: String, example: 'nums' })
  @IsString()
  name: string;

  @ApiProperty({ type: String, example: 'arrayOfnum' })
  @IsString()
  type: string;
}

export class CreateTestUploadDto {
  @ApiProperty({
    type: [SignatureParameterDto],
    example: [
      { name: 'nums', type: 'arrayOfnum' },
      { name: 'target', type: 'int' },
    ],
    description:
      'The function parameters in order: name and data type. Every uploaded .in file is checked against these types.',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SignatureParameterDto)
  inputs: SignatureParameterDto[];

  @ApiProperty({
    type: String,
    example: 'int',
    description:
      'The data type of the output; every .out file is checked against it.',
  })
  @IsOptional()
  @IsString()
  output: string;

  @ApiProperty({
    type: Number,
    example: 20,
    description:
      'How many tests will be uploaded; the commit checks the count.',
  })
  @IsOptional()
  @IsInt()
  testCount: number;

  @ApiProperty({
    enum: ['active', 'empty'],
    required: false,
    description:
      '"active" starts from the current version\'s files (to change a few tests); "empty" replaces all. Default: "active" when a version exists.',
  })
  @IsOptional()
  @IsIn(['active', 'empty'])
  startFrom?: 'active' | 'empty';

  @ApiProperty({
    type: Number,
    required: false,
    nullable: true,
    example: 3,
    description:
      'The version the admin is looking at (null when there is none yet).',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  baseVersion?: number | null;

  @ApiProperty({
    type: Boolean,
    required: false,
    description:
      'A question has one open upload at a time. true discards the open one and starts this one; otherwise the call fails with UPLOAD_IN_PROGRESS.',
  })
  @IsOptional()
  @IsBoolean()
  replaceOpen?: boolean;
}

export class KeptInputDto {
  @ApiProperty({
    type: String,
    required: false,
    example: 'input1',
    description: 'New name of the input; left out = keep its name.',
  })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiProperty({
    type: Number,
    example: 0,
    description: 'The position this input has now (0 = first).',
  })
  @IsInt()
  @Min(0)
  from: number;
}

export class RemoveInputsDto {
  @ApiProperty({
    type: [KeptInputDto],
    example: [
      { name: 'input1', from: 0 },
      { name: 'input2', from: 2 },
    ],
    description:
      'The inputs to keep, in order. Inputs that are not listed are removed from every test case.',
  })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => KeptInputDto)
  inputs: KeptInputDto[];

  @ApiProperty({
    type: Number,
    required: false,
    nullable: true,
    example: 3,
    description: 'The version the admin is looking at.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  baseVersion?: number | null;
}

export class CommitTestUploadDto {
  @ApiProperty({
    type: Number,
    required: false,
    nullable: true,
    example: 3,
    description:
      'The version the upload started from (null when there was none).',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  baseVersion?: number | null;
}

export class CodingPlatformDto {
  language: 'cpp' | 'python' | 'java' | 'javascript';
  inputMode?: 'SIMPLE' | 'HYBRID' | 'INTERACTIVE';
  multipleTests?: boolean;
}
