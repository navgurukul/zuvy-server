import { Module } from '@nestjs/common';
import { MentorSlotController } from './mentor-slot.controller';
import { MentorSlotService } from './mentor-slot.service';
import { MentorSlotJob } from './jobs/mentor-slot.job';
import { MentorAttendanceJob } from './jobs/mentor-attendance.job';
import { MentorRecurrenceService } from './recurrence/mentor-recurrence.service';
import { MentorMetricsService } from './metrics/mentor-metrics.service';
import { MentorMetricsController } from './metrics/mentor-metrics.controller';
import { MentorRecurrenceController } from './recurrence/mentor-recurrence.controller';
import { SessionController } from './session/session.controller';
import { SessionService } from './session/session.service';
import { MentorPublicController } from './public/mentor-public.controller';
import { MentorPublicService } from './public/mentor-public.service';
import { StudentMentorSlotController } from './student-mentor-slot.controller';
import { InstructorMentorSlotController } from './instructor-mentor-slot.controller';
import { GoogleModule } from 'src/integrations/google/google.module';
import { NewNotificationModule } from '../notification/notification.module';
import { ZoomModule } from 'src/services/zoom/zoom.module';
import { ZoomLicenseModule } from '../zoom-license/zoom-license.module';
import { NotificationModule } from 'src/notification/notification.module';
import { TrackinglogModule } from 'src/trackinglog/trackinglog.module';
import { RbacModule } from '../../rbac/rbac.module';
import { AdminMentorSessionsController } from './admin-md/admin-mentor-sessions-md.controller';
import { AdminMentorSessionsService } from './admin-md/admin-mentor-sessions-md.service';
import { AdminMentorSessionController } from './admin/admin-mentor-session.controller';
import { AdminMentorSessionExportService } from './admin/admin-mentor-session-export.service';
import { AdminMentorSessionService } from './admin/admin-mentor-session.service';
import { MentorshipConfigService } from './mentorship-rules/mentorship-config.service';
import { CreditService } from './mentorship-rules/credit.service';
import { MentorSkillsService } from './skills/mentor-skills.service';

@Module({
  imports: [
    GoogleModule,
    NewNotificationModule,
    ZoomModule,
    ZoomLicenseModule,
    NotificationModule,
    TrackinglogModule,
    RbacModule,
  ],
  controllers: [
    MentorSlotController,
    MentorRecurrenceController,
    MentorMetricsController,
    MentorPublicController,
    SessionController,
    StudentMentorSlotController,
    InstructorMentorSlotController,
    AdminMentorSessionsController,
    AdminMentorSessionController,
  ],
  providers: [
    MentorSlotService,
    MentorRecurrenceService,
    MentorMetricsService,
    MentorSlotJob,
    MentorAttendanceJob,
    MentorPublicService,
    SessionService,
    MentorshipConfigService,
    CreditService,
    MentorSkillsService,
    AdminMentorSessionsService,
    AdminMentorSessionService,
    AdminMentorSessionExportService,
  ],
  exports: [
    MentorSlotService,
    MentorshipConfigService,
    CreditService,
    MentorSkillsService,
  ],
})
export class MentorSlotModule {}
